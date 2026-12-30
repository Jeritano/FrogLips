//! Parses untrusted documents in a short-lived copy of this program.
//!
//! The HTML and PDF libraries recurse as deep as the document says, inflate
//! whatever it contains and may panic. In this process any of that could take
//! down the app. So each document is handed to a child that gets nothing but
//! the bytes: limited stack, memory, CPU time, wall-clock time and output, and
//! no access to files or the network. Whatever happens in there comes back to
//! the caller as an ordinary error.

use std::io::{Read, Write};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

/// First argument that turns this program into a parser child.
const CHILD_FLAG: &str = "--parse-helper";

/// What the child is asked to do with its input.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Job {
    /// HTML page to readable text.
    HtmlText,
    /// PDF file to its text.
    PdfText,
    /// ollama.com search page to JSON.
    OllamaLibrary,
    /// ollama.com version page of one model to JSON.
    OllamaTags,
}

impl Job {
    const ALL: [Job; 4] = [
        Job::HtmlText,
        Job::PdfText,
        Job::OllamaLibrary,
        Job::OllamaTags,
    ];

    fn name(self) -> &'static str {
        match self {
            Job::HtmlText => "html-text",
            Job::PdfText => "pdf-text",
            Job::OllamaLibrary => "ollama-library",
            Job::OllamaTags => "ollama-tags",
        }
    }

    fn limits(self) -> Limits {
        const MIB: u64 = 1024 * 1024;
        match self {
            Job::HtmlText | Job::OllamaLibrary | Job::OllamaTags => Limits {
                wall: Duration::from_secs(10),
                memory: 512 * MIB,
                output: 8 * MIB as usize,
            },
            Job::PdfText => Limits {
                wall: Duration::from_secs(30),
                memory: 1024 * MIB,
                output: 32 * MIB as usize,
            },
        }
    }

    /// Runs in the child only.
    fn run(self, input: &[u8]) -> Result<Vec<u8>, String> {
        match self {
            // The converter copies a link's address as it stands. No character
            // that steers a terminal may come along (RUSTSEC-2026-0736).
            Job::HtmlText => html2text::from_read(input, 100)
                .map(|text| text.replace(|c: char| c.is_control() && c != '\n' && c != '\t', ""))
                .map(String::into_bytes)
                .map_err(|e| e.to_string()),
            Job::PdfText => pdf_extract::extract_text_from_mem(input)
                .map(String::into_bytes)
                .map_err(|e| e.to_string()),
            Job::OllamaLibrary => {
                let html = String::from_utf8_lossy(input);
                serde_json::to_vec(&crate::ollama_library::parse_search(&html))
                    .map_err(|e| e.to_string())
            }
            Job::OllamaTags => {
                let html = String::from_utf8_lossy(input);
                serde_json::to_vec(&crate::ollama_library::parse_tags(&html))
                    .map_err(|e| e.to_string())
            }
        }
    }
}

struct Limits {
    wall: Duration,
    memory: u64,
    output: usize,
}

/// Stack of the parsing thread. Deep enough for any real document.
const PARSE_STACK: usize = 64 * 1024 * 1024;

/// Parsed text, cut at the job's output limit.
#[derive(Debug)]
pub struct Parsed {
    pub bytes: Vec<u8>,
    /// Length before cutting.
    pub total_len: u64,
}

impl Parsed {
    /// The result as text. A character cut in half at the end is dropped.
    pub fn into_text(self) -> String {
        match String::from_utf8(self.bytes) {
            Ok(s) => s,
            Err(e) => {
                let good = e.utf8_error().valid_up_to();
                let mut bytes = e.into_bytes();
                bytes.truncate(good);
                String::from_utf8(bytes).unwrap_or_default()
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    /// The parser read the document and refused it.
    Invalid(String),
    /// The document crashed the parser or ran into a limit.
    TooHostile(&'static str),
    /// The child could not be started or talked to; says nothing about the document.
    Unavailable(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::Invalid(m) => f.write_str(m),
            ParseError::TooHostile(m) => write!(f, "the document {m}"),
            ParseError::Unavailable(m) => write!(f, "parser could not be started: {m}"),
        }
    }
}

/* ── Parent side ─────────────────────────────────────────────────────────── */

/// Marks the start of the child's answer: status byte, full length, payload.
const MAGIC: &[u8; 8] = b"FLPARSE1";
const STATUS_OK: u8 = 0;
const STATUS_INVALID: u8 = 1;

const EXIT_CRASHED: i32 = 81;
const EXIT_MEMORY: i32 = 82;
const EXIT_CPU: i32 = 83;
/// The child could not give up files and network, so it did not read its input.
const EXIT_NO_SANDBOX: i32 = 84;
const NO_SANDBOX: &str =
    "the macOS sandbox could not be applied to the parser, so the document was not parsed";

/// At most this many children at once; more callers wait their turn.
const MAX_CHILDREN: usize = 3;
static RUNNING: Mutex<usize> = Mutex::new(0);
static SLOT_FREE: Condvar = Condvar::new();

struct Slot;

impl Slot {
    fn take() -> Slot {
        let mut n = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        while *n >= MAX_CHILDREN {
            n = SLOT_FREE.wait(n).unwrap_or_else(|e| e.into_inner());
        }
        *n += 1;
        Slot
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        *RUNNING.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        SLOT_FREE.notify_one();
    }
}

/// Parse `input` in a child process. Blocks for at most the job's time limit
/// plus the wait for a free slot; async callers use [`parse`].
pub fn parse_blocking(job: Job, input: Vec<u8>) -> Result<Parsed, ParseError> {
    let _slot = Slot::take();
    let limits = job.limits();
    let deadline = Instant::now() + limits.wall;
    let unavailable = |e: std::io::Error| ParseError::Unavailable(e.to_string());

    let mut child = child_command(job)
        .map_err(unavailable)?
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(unavailable)?;

    // The child reads everything before it answers, but a crashed one stops
    // reading, so write from a thread and ignore a closed pipe.
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(ParseError::Unavailable("no pipe to the reader".into()));
    };
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let max_answer = limits.output as u64 + 64 * 1024;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(max_answer).read_to_end(&mut buf);
        buf
    });

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let _ = writer.join();
    let answer = reader.join().unwrap_or_default();
    match status {
        None => Err(ParseError::TooHostile("took too long to process")),
        Some(status) => {
            let r = read_answer(status, answer);
            if status.code() == Some(EXIT_NO_SANDBOX) {
                static LOGGED: std::sync::Once = std::sync::Once::new();
                LOGGED.call_once(|| {
                    crate::diagnostics::warn_with("parser", NO_SANDBOX, serde_json::json!({}));
                });
            }
            r
        }
    }
}

/// [`parse_blocking`] for async callers.
pub async fn parse(job: Job, input: Vec<u8>) -> Result<Parsed, ParseError> {
    tokio::task::spawn_blocking(move || parse_blocking(job, input))
        .await
        .map_err(|e| ParseError::Unavailable(e.to_string()))?
}

fn read_answer(status: ExitStatus, mut answer: Vec<u8>) -> Result<Parsed, ParseError> {
    match status.code() {
        Some(0) => {}
        Some(EXIT_MEMORY) => return Err(ParseError::TooHostile("needs too much memory")),
        Some(EXIT_CPU) => return Err(ParseError::TooHostile("took too long to process")),
        Some(EXIT_NO_SANDBOX) => return Err(ParseError::Unavailable(NO_SANDBOX.to_string())),
        _ => {
            return Err(ParseError::TooHostile(
                "is malformed and stopped the parser",
            ))
        }
    }
    let header = MAGIC.len() + 1 + 8;
    let start = answer
        .windows(MAGIC.len())
        .position(|w| w == MAGIC)
        .filter(|s| answer.len() >= s + header)
        .ok_or_else(|| ParseError::Unavailable("no answer from the parser".to_string()))?;
    let body = start + header;
    let ok = answer[start + MAGIC.len()] == STATUS_OK;
    let mut len = [0u8; 8];
    len.copy_from_slice(&answer[body - 8..body]);
    let parsed = Parsed {
        total_len: u64::from_le_bytes(len),
        bytes: answer.split_off(body),
    };
    if ok {
        Ok(parsed)
    } else {
        Err(ParseError::Invalid(parsed.into_text()))
    }
}

#[cfg(not(test))]
fn child_command(job: Job) -> std::io::Result<Command> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.env_clear().arg(CHILD_FLAG).arg(job.name());
    Ok(cmd)
}

// The test binary has its own main, so the child enters through a test.
#[cfg(test)]
fn child_command(job: Job) -> std::io::Result<Command> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.env_clear()
        .env(tests::CHILD_ENV, job.name())
        .args(["--exact", "parse_helper::tests::child_entry"])
        .args(["--nocapture", "--test-threads=1"]);
    Ok(cmd)
}

/* ── Child side ──────────────────────────────────────────────────────────── */

/// Called first thing in `run()`. In a parser child this does the job and
/// exits before any app state is read or created.
pub fn run_if_child() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|a| a != CHILD_FLAG) {
        return;
    }
    let name = args.next().unwrap_or_default();
    child_main(&name.to_string_lossy());
}

fn child_main(job_name: &str) -> ! {
    let Some(job) = Job::ALL.into_iter().find(|j| j.name() == job_name) else {
        std::process::exit(2);
    };
    let limits = job.limits();
    // Keep the answer channel private: nothing a library prints can reach it.
    let mut out = claim_stdout();
    confine(&limits);

    let mut input = Vec::new();
    if std::io::stdin().lock().read_to_end(&mut input).is_err() {
        exit_now(EXIT_CRASHED);
    }
    let result = std::thread::Builder::new()
        .stack_size(PARSE_STACK)
        .spawn(move || {
            guard_thread_stack();
            job.run(&input)
        })
        .and_then(|t| {
            t.join()
                .map_err(|_| std::io::Error::other("parser panicked"))
        });
    let (status, mut bytes) = match result {
        Ok(Ok(b)) => (STATUS_OK, b),
        Ok(Err(m)) => (STATUS_INVALID, m.into_bytes()),
        Err(_) => exit_now(EXIT_CRASHED),
    };
    let total_len = bytes.len() as u64;
    bytes.truncate(limits.output);
    let mut head = MAGIC.to_vec();
    head.push(status);
    head.extend_from_slice(&total_len.to_le_bytes());
    let sent = out.write_all(&head).and_then(|_| out.write_all(&bytes));
    // Skips destructors and exit handlers, which have nothing to add.
    exit_now(if sent.is_ok() { 0 } else { EXIT_CRASHED });
}

fn exit_now(code: i32) -> ! {
    // SAFETY: `_exit` ends the process without running any more of its code.
    unsafe { libc::_exit(code) }
}

/// Move stdout to a private descriptor and point the standard one at /dev/null.
fn claim_stdout() -> std::fs::File {
    use std::os::fd::{AsRawFd, FromRawFd};
    // SAFETY: plain descriptor calls on our own stdout; the duplicate is owned
    // only by the returned file.
    unsafe {
        let fd = libc::dup(1);
        if fd < 0 {
            exit_now(EXIT_CRASHED);
        }
        if let Ok(null) = std::fs::OpenOptions::new().write(true).open("/dev/null") {
            libc::dup2(null.as_raw_fd(), 1);
        }
        std::fs::File::from_raw_fd(fd)
    }
}

/// Apply every process-wide limit before any input is read.
fn confine(limits: &Limits) {
    let cpu = limits.wall.as_secs();
    set_rlimit(libc::RLIMIT_CPU, cpu, cpu + 1);
    set_rlimit(libc::RLIMIT_CORE, 0, 0);
    set_rlimit(libc::RLIMIT_FSIZE, 0, 0);

    // Crashes exit quietly with a code instead of leaving a crash report.
    for sig in [
        libc::SIGSEGV,
        libc::SIGBUS,
        libc::SIGILL,
        libc::SIGABRT,
        libc::SIGTRAP,
        libc::SIGXCPU,
    ] {
        // SAFETY: the handler only calls `_exit`, which is async-signal-safe.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_fatal_signal as extern "C" fn(libc::c_int) as usize;
            action.sa_flags = libc::SA_ONSTACK;
            libc::sigaction(sig, &action, std::ptr::null_mut());
        }
    }

    // macOS does not enforce a memory limit on a process, so watch it here.
    let max = limits.memory;
    let watcher = std::thread::Builder::new().spawn(move || loop {
        if peak_memory() > max {
            exit_now(EXIT_MEMORY);
        }
        std::thread::sleep(Duration::from_millis(2));
    });
    if watcher.is_err() {
        exit_now(EXIT_CRASHED);
    }
    if !drop_privileges() {
        exit_now(EXIT_NO_SANDBOX);
    }
}

extern "C" fn on_fatal_signal(sig: libc::c_int) {
    exit_now(if sig == libc::SIGXCPU {
        EXIT_CPU
    } else {
        EXIT_CRASHED
    });
}

/// Give this thread a separate signal stack, so that running out of its own
/// stack still reaches the handler.
fn guard_thread_stack() {
    const SIZE: usize = 128 * 1024;
    let stack = Box::leak(vec![0u8; SIZE].into_boxed_slice());
    // SAFETY: the buffer lives for the rest of the process.
    unsafe {
        let mut ss: libc::stack_t = std::mem::zeroed();
        ss.ss_sp = stack.as_mut_ptr().cast();
        ss.ss_size = SIZE;
        libc::sigaltstack(&ss, std::ptr::null_mut());
    }
}

#[cfg(target_os = "macos")]
type Resource = libc::c_int;
#[cfg(not(target_os = "macos"))]
type Resource = libc::__rlimit_resource_t;

fn set_rlimit(which: Resource, soft: u64, hard: u64) {
    let lim = libc::rlimit {
        rlim_cur: soft as libc::rlim_t,
        rlim_max: hard as libc::rlim_t,
    };
    // SAFETY: a valid struct for a limit of this process.
    unsafe {
        libc::setrlimit(which, &lim);
    }
}

/// Highest resident memory of this process so far, in bytes.
fn peak_memory() -> u64 {
    // SAFETY: fills a zeroed struct for this process.
    let peak = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut usage);
        usage.ru_maxrss as u64
    };
    if cfg!(target_os = "macos") {
        peak
    } else {
        peak * 1024
    }
}

/// Give up files, network and every other system service for good. Pipes that
/// are already open keep working. False when the sandbox could not be applied
/// (for example when this app was itself started inside one); the child then
/// refuses to parse.
#[cfg(target_os = "macos")]
fn drop_privileges() -> bool {
    apply_sandbox(c"(version 1)(deny default)")
}

#[cfg(target_os = "macos")]
fn apply_sandbox(profile: &std::ffi::CStr) -> bool {
    extern "C" {
        fn sandbox_init(
            profile: *const libc::c_char,
            flags: u64,
            error: *mut *mut libc::c_char,
        ) -> libc::c_int;
        fn sandbox_free_error(error: *mut libc::c_char);
    }
    let mut err = std::ptr::null_mut();
    // SAFETY: a NUL-terminated profile and a valid out-pointer; the error
    // string, when set, is freed with the matching call.
    unsafe {
        let rc = sandbox_init(profile.as_ptr(), 0, &mut err);
        if !err.is_null() {
            sandbox_free_error(err);
        }
        rc == 0
    }
}

/// No such sandbox off macOS; the process limits still apply.
#[cfg(not(target_os = "macos"))]
fn drop_privileges() -> bool {
    true
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(super) const CHILD_ENV: &str = "FROGLIPS_TEST_PARSE_JOB";

    /// Not a test of its own: the child process of every other test here.
    #[test]
    fn child_entry() {
        match std::env::var(CHILD_ENV) {
            Ok(job) if job == "files" => {
                let before = std::fs::File::open("/etc/hosts").is_ok();
                let applied = drop_privileges();
                let after = std::fs::File::open("/etc/hosts").is_ok();
                exit_now(if applied && before && !after { 0 } else { 1 });
            }
            Ok(job) => child_main(&job),
            Err(_) => {}
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn child_cannot_open_files() {
        let status = child_command(Job::HtmlText)
            .unwrap()
            .env(CHILD_ENV, "files")
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }

    /// Started inside another sandbox, the child cannot apply its own, and
    /// refuses the document instead of parsing it with the outer rights.
    #[cfg(target_os = "macos")]
    #[test]
    fn child_refuses_to_parse_when_its_sandbox_cannot_be_applied() {
        if !std::path::Path::new("/usr/bin/sandbox-exec").exists() {
            return;
        }
        let inner = child_command(Job::HtmlText).unwrap();
        let mut outer = Command::new("/usr/bin/sandbox-exec");
        outer
            .args(["-p", "(version 1)(allow default)"])
            .arg(inner.get_program())
            .args(inner.get_args())
            .env_clear();
        for (k, v) in inner.get_envs() {
            if let Some(v) = v {
                outer.env(k, v);
            }
        }
        let mut child = outer
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(b"<p>hi").unwrap();
        let out = child.wait_with_output().unwrap();
        assert_eq!(out.status.code(), Some(EXIT_NO_SANDBOX));
        match read_answer(out.status, out.stdout) {
            Err(ParseError::Unavailable(m)) => assert!(m.contains("sandbox"), "{m}"),
            other => panic!("{other:?}"),
        }
    }

    fn html(input: impl Into<String>) -> Result<Parsed, ParseError> {
        parse_blocking(Job::HtmlText, input.into().into_bytes())
    }

    fn hostile<T: std::fmt::Debug>(r: Result<T, ParseError>) {
        assert!(matches!(r, Err(ParseError::TooHostile(_))), "{r:?}");
    }

    #[test]
    fn ordinary_page_converts_as_before() {
        let page = "<html><body><h1>Title</h1><p>Hello <b>world</b> &amp; all</p>\
                    <table><tr><td>a<td>b</table><dl><dt>t<dd>d</dl></body></html>";
        let direct = html2text::from_read(page.as_bytes(), 100).unwrap();
        let parsed = html(page).unwrap();
        assert_eq!(parsed.total_len, direct.len() as u64);
        assert_eq!(parsed.into_text(), direct);
    }

    #[test]
    fn links_stay_usable_and_carry_no_control_characters() {
        let text = html(
            "<p>\u{1b}[2Jhi <a href=\"/item?id=5&amp;p=2#top\">one</a> \
             <a href=\"/x\u{1b}]0;title\u{7}\u{9b}31m\">two</a>",
        )
        .unwrap()
        .into_text();
        assert!(text.contains("/item?id=5&p=2#top"), "{text:?}");
        assert!(
            !text.chars().any(|c| c.is_control() && c != '\n'),
            "{text:?}"
        );
    }

    #[test]
    fn endlessly_nested_lists_only_stop_the_child() {
        hostile(html("<dl><dt>".repeat(30_000)));
        hostile(html(format!("<ol>{}x", "<q>".repeat(340_000))));
        // The app side is still fine.
        assert!(html("<p>ok").is_ok());
    }

    #[test]
    fn huge_table_runs_into_the_memory_limit() {
        let n = 120_000;
        hostile(html(format!(
            "<table>{}{}</table>",
            "<tr>".repeat(n),
            "<td>".repeat(n)
        )));
    }

    #[test]
    fn overflowing_colspan_is_an_error_not_a_hang() {
        hostile(html(
            "<table><tr><td colspan=18446744073709551615>a<td>b</table>",
        ));
    }

    /// A PDF from numbered objects; object 1 must be the catalog.
    fn pdf(objects: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"%PDF-1.5\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for o in offsets {
            out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
        let mut o = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        o.extend_from_slice(data);
        o.extend_from_slice(b"\nendstream");
        o
    }

    /// One page whose content is `content`, with extra page entries and objects
    /// numbered from 5.
    fn one_page(page_extra: &str, content: Vec<u8>, more: Vec<Vec<u8>>) -> Vec<u8> {
        let page = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R {page_extra} >>"
        );
        let mut objects = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            page.into_bytes(),
            content,
        ];
        objects.extend(more);
        pdf(&objects)
    }

    pub(crate) fn text_pdf(text: &str) -> Vec<u8> {
        one_page(
            "/Resources << /Font << /F1 5 0 R >> >>",
            stream(
                "",
                format!("BT /F1 12 Tf 10 100 Td ({text}) Tj ET").as_bytes(),
            ),
            vec![
                b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                    .to_vec(),
            ],
        )
    }

    pub(crate) fn self_drawing_pdf() -> Vec<u8> {
        one_page(
            "/Resources << /XObject << /X 5 0 R >> >>",
            stream("", b"/X Do"),
            vec![stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 10 10]",
                b"/X Do",
            )],
        )
    }

    fn zlib(data: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    #[test]
    fn ordinary_pdf_gives_its_text() {
        let text = parse_blocking(Job::PdfText, text_pdf("Hello from a file"))
            .unwrap()
            .into_text();
        assert!(text.contains("Hello from a file"), "{text:?}");
    }

    #[test]
    fn pdf_that_draws_itself_only_stops_the_child() {
        hostile(parse_blocking(Job::PdfText, self_drawing_pdf()));
    }

    #[test]
    fn pdf_page_tree_loop_is_stopped() {
        // No /MediaBox anywhere, and the page tree's parent is itself.
        let doc = pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>".to_vec(),
            stream("", b""),
        ]);
        hostile(parse_blocking(Job::PdfText, doc));
    }

    #[test]
    fn pdf_that_inflates_without_end_is_stopped() {
        // Tens of megabytes of operators from a few hundred bytes.
        let layer = zlib(&b"1 0 0 1 0 0 cm ".repeat(1 << 21));
        let many = zlib(&layer);
        let bomb = one_page(
            "",
            stream("/Filter [/FlateDecode /FlateDecode]", &many),
            vec![],
        );
        assert!(bomb.len() < 1024 * 1024);
        hostile(parse_blocking(Job::PdfText, bomb));
    }

    #[test]
    fn refused_document_says_why() {
        match parse_blocking(Job::PdfText, b"not a pdf".to_vec()) {
            Err(ParseError::Invalid(m)) => assert!(!m.is_empty()),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn cut_text_ends_on_a_whole_character() {
        let p = Parsed {
            bytes: "añ".as_bytes()[..2].to_vec(),
            total_len: 3,
        };
        assert_eq!(p.into_text(), "a");
    }
}
