//! How sandboxed children are started and stopped.
//!
//! A caged child runs in its own session with file-size and core limits, as
//! its own responsible process (so the app's macOS privacy permissions, such
//! as Accessibility or Screen Recording, are not lent to it), and with no
//! open descriptor of the app's except its standard streams. Every caged
//! child carries a mark in its sandbox profile; when its command ends, and
//! when the app quits or starts, every process still carrying the mark is
//! stopped, including ones that left the session or were adopted by launchd.

use std::ffi::{CString, OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// How a child of [`super::shell::capped_output`] is started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Spawn {
    /// A trusted helper of the app's own (pbpaste, ps): started as is.
    Direct,
    /// A command, helper or snippet the sandbox holds: its own session, the
    /// limits, its own responsible process, stopped with its command.
    Caged,
    /// The AppleScript tool: like [`Spawn::Caged`], but it keeps the app's
    /// macOS permissions, since driving other apps with them is its purpose
    /// (every script is shown to the person first).
    Scripting,
}

/* ── Marks ──────────────────────────────────────────────────────────────── */

/// Service names that exist nowhere. A caged child's profile refuses to look
/// up the first three, which no other sandbox does, and never the probe.
const MARK_ALL: &str = "com.joseph.froglips.cage";
const MARK_PROBE: &str = "com.joseph.froglips.cage.probe";

static NEXT_MARK: AtomicU64 = AtomicU64::new(1);

/// The mark of one caged command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CageMark(String);

impl CageMark {
    pub(crate) fn new() -> Self {
        let n = NEXT_MARK.fetch_add(1, Ordering::Relaxed);
        Self(format!("{MARK_ALL}.run.{}.{n}", std::process::id()))
    }

    /// The profile rule that marks every process of this command: this
    /// command's name, this app's and every cage's.
    pub(crate) fn rule(&self) -> String {
        format!(
            "(deny mach-lookup (global-name \"{MARK_ALL}\") (global-name \"{}\") (global-name \"{}\"))\n",
            app_mark(std::process::id()),
            self.0
        )
    }

    pub(crate) fn name(&self) -> &str {
        &self.0
    }

    /// `profile` with this mark as its first rule, where [`Self::of`] finds it.
    pub(crate) fn mark_profile(&self, profile: &str) -> String {
        let body = profile.strip_prefix(PROFILE_HEAD).unwrap_or(profile);
        format!("{PROFILE_HEAD}{}{body}", self.rule())
    }

    /// The mark of a command [`Self::mark_profile`] made: sandbox-exec given a
    /// profile whose first rule is a mark. Read from the profile itself, so
    /// nothing the command's own arguments or environment hold can name
    /// another one.
    pub(crate) fn of(cmd: &std::process::Command) -> Option<Self> {
        if cmd.get_program() != OsStr::new(super::shell::SANDBOX_EXEC) {
            return None;
        }
        let mut args = cmd.get_args();
        if args.next()? != OsStr::new("-p") {
            return None;
        }
        let profile = args.next()?.to_str()?;
        let first = profile.strip_prefix(PROFILE_HEAD)?.lines().next()?;
        let prefix = format!(
            "(deny mach-lookup (global-name \"{MARK_ALL}\") (global-name \"{}\") (global-name \"",
            app_mark(std::process::id())
        );
        let name = first.strip_prefix(&prefix)?.strip_suffix("\"))")?;
        name.starts_with(&format!("{MARK_ALL}.run."))
            .then(|| Self(name.to_string()))
    }
}

/// How every profile starts.
const PROFILE_HEAD: &str = "(version 1)\n";

fn app_mark(pid: u32) -> String {
    format!("{MARK_ALL}.app.{pid}")
}

extern "C" {
    static SANDBOX_CHECK_NO_REPORT: libc::c_int;
    fn sandbox_check(
        pid: libc::pid_t,
        operation: *const libc::c_char,
        kind: libc::c_int,
        ...
    ) -> libc::c_int;
}

/// `SANDBOX_FILTER_GLOBAL_NAME` in the sandbox's own numbering.
const FILTER_GLOBAL_NAME: libc::c_int = 2;

/// Whether `pid`'s sandbox refuses the service `name` (and so is marked
/// with it) while it allows the probe, which tells a mark from a sandbox
/// that refuses every unknown service.
fn carries(pid: libc::pid_t, name: &str) -> bool {
    let check = |n: &str| -> Option<bool> {
        let n = CString::new(n).ok()?;
        // SAFETY: valid NUL-terminated strings for the variadic name filter;
        // the call only reads them.
        let r = unsafe {
            sandbox_check(
                pid,
                c"mach-lookup".as_ptr(),
                FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT,
                n.as_ptr(),
            )
        };
        Some(r == 1)
    };
    check(name) == Some(true) && check(MARK_PROBE) == Some(false)
}

/// Every process id on this Mac but this one.
fn all_pids() -> Vec<libc::pid_t> {
    // SAFETY: a null buffer asks for the count only.
    let n = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if n <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0 as libc::pid_t; n as usize + 64];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    // SAFETY: the buffer holds `bytes` bytes.
    let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(got.max(0) as usize);
    let me = std::process::id() as libc::pid_t;
    pids.retain(|&p| p > 1 && p != me);
    pids
}

/// Stop every process that carries `name`, until none is left (one may
/// start another while it is being stopped). Returns how many were stopped.
fn stop_carrying(name: &str) -> usize {
    let mut stopped = 0;
    for _ in 0..8 {
        let found: Vec<_> = all_pids()
            .into_iter()
            .filter(|&p| carries(p, name))
            .collect();
        if found.is_empty() {
            break;
        }
        for p in found {
            // SAFETY: SIGKILL to a process id; a process already gone is fine.
            if unsafe { libc::kill(p, libc::SIGKILL) } == 0 {
                stopped += 1;
            }
        }
    }
    stopped
}

/// Stop what is left of one command: its process group, then every process
/// with its mark. Returns how many processes were still running.
pub(crate) fn stop_command(pgid: Option<i32>, mark: Option<&CageMark>) -> usize {
    let mut left = 0;
    if let Some(g) = pgid.filter(|g| *g > 1) {
        // SAFETY: killpg on the child's own group; ESRCH when it is empty.
        if unsafe { libc::killpg(g, libc::SIGKILL) } == 0 {
            left += 1;
        }
    }
    if let Some(m) = mark {
        left += stop_carrying(m.name());
    }
    left
}

/// When the app quits: stop every caged process this app started.
pub fn stop_all_at_exit() {
    let n = stop_carrying(&app_mark(std::process::id()));
    if n > 0 {
        crate::diagnostics::warn_with(
            "shell",
            "stopped sandboxed processes still running at quit",
            serde_json::json!({ "count": n }),
        );
    }
}

/// When the app starts: stop caged processes whose app is no longer running
/// (left over after a crash). Those of another running copy of the app stay.
pub fn stop_orphans_at_start() {
    let pids = all_pids();
    let orphans: Vec<_> = pids
        .iter()
        .copied()
        .filter(|&p| carries(p, MARK_ALL))
        .filter(|&p| {
            !pids
                .iter()
                .chain(std::iter::once(&(std::process::id() as libc::pid_t)))
                .any(|&owner| owner != p && carries(p, &app_mark(owner as u32)))
        })
        .collect();
    for p in &orphans {
        // SAFETY: SIGKILL to a process id.
        unsafe {
            libc::kill(*p, libc::SIGKILL);
        }
    }
    if !orphans.is_empty() {
        crate::diagnostics::warn_with(
            "shell",
            "stopped sandboxed processes left over from an earlier run of the app",
            serde_json::json!({ "count": orphans.len() }),
        );
    }
}

/* ── Starting a caged child ─────────────────────────────────────────────── */

extern "C" {
    fn responsibility_spawnattrs_setdisclaim(
        attrs: *mut libc::posix_spawnattr_t,
        disclaim: libc::c_int,
    ) -> libc::c_int;
    fn posix_spawn_file_actions_addinherit_np(
        actions: *mut libc::posix_spawn_file_actions_t,
        fd: libc::c_int,
    ) -> libc::c_int;
}

/// The process `pid` that macOS holds responsible for `pid` (whose privacy
/// permissions it uses).
#[cfg(test)]
pub(crate) fn responsible_pid(pid: libc::pid_t) -> libc::pid_t {
    extern "C" {
        fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
    }
    // SAFETY: a plain query by process id.
    unsafe { responsibility_get_pid_responsible_for_pid(pid) }
}

/// Everything the forked child needs to replace itself with the program,
/// built before the fork so the child only makes system calls.
struct ExecPlan {
    attr: libc::posix_spawnattr_t,
    actions: libc::posix_spawn_file_actions_t,
    path: CString,
    _argv: Vec<CString>,
    argv_ptrs: Vec<*mut libc::c_char>,
    _envp: Vec<CString>,
    envp_ptrs: Vec<*mut libc::c_char>,
}

// SAFETY: the plan is only read, by the forked child, and freed by the
// parent once the command is dropped.
unsafe impl Send for ExecPlan {}
unsafe impl Sync for ExecPlan {}

impl Drop for ExecPlan {
    fn drop(&mut self) {
        // SAFETY: both were initialized in `ExecPlan::new` and are freed once.
        unsafe {
            libc::posix_spawnattr_destroy(&mut self.attr);
            libc::posix_spawn_file_actions_destroy(&mut self.actions);
        }
    }
}

fn c_string(s: &OsStr) -> Option<CString> {
    CString::new(s.as_bytes()).ok()
}

/// The environment `cmd` gives its child: the app's own, with the command's
/// changes. Caged commands never clear the environment first.
fn child_env(cmd: &std::process::Command) -> Vec<(OsString, OsString)> {
    let mut env: std::collections::BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    for (k, v) in cmd.get_envs() {
        match v {
            Some(v) => env.insert(k.to_os_string(), v.to_os_string()),
            None => env.remove(k),
        };
    }
    env.into_iter().collect()
}

/// `program` as an absolute path, looked up on `path_var` (absolute folders
/// only) when it is a bare name.
fn resolve_program(program: &OsStr, path_var: Option<&OsStr>) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let p = Path::new(program);
    if program.as_bytes().contains(&b'/') {
        return Some(p.to_path_buf());
    }
    std::env::split_paths(path_var?)
        .filter(|d| d.is_absolute())
        .map(|d| d.join(p))
        .find(|c| {
            std::fs::metadata(c).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

impl ExecPlan {
    fn new(cmd: &std::process::Command, disclaim: bool) -> Option<Self> {
        let env = child_env(cmd);
        let path_var = env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.as_os_str());
        let path = c_string(resolve_program(cmd.get_program(), path_var)?.as_os_str())?;
        let argv: Vec<CString> = std::iter::once(cmd.get_program())
            .chain(cmd.get_args())
            .map(c_string)
            .collect::<Option<_>>()?;
        let envp: Vec<CString> = env
            .iter()
            .map(|(k, v)| {
                let mut kv = k.as_bytes().to_vec();
                kv.push(b'=');
                kv.extend_from_slice(v.as_bytes());
                CString::new(kv).ok()
            })
            .collect::<Option<_>>()?;
        let ptrs = |v: &[CString]| -> Vec<*mut libc::c_char> {
            v.iter()
                .map(|c| c.as_ptr() as *mut libc::c_char)
                .chain(std::iter::once(std::ptr::null_mut()))
                .collect()
        };
        let (argv_ptrs, envp_ptrs) = (ptrs(&argv), ptrs(&envp));
        let mut attr: libc::posix_spawnattr_t = std::ptr::null_mut();
        let mut actions: libc::posix_spawn_file_actions_t = std::ptr::null_mut();
        // SAFETY: initializing fresh attribute and action objects, each
        // destroyed once by Drop.
        unsafe {
            if libc::posix_spawnattr_init(&mut attr) != 0 {
                return None;
            }
            if libc::posix_spawn_file_actions_init(&mut actions) != 0 {
                libc::posix_spawnattr_destroy(&mut attr);
                return None;
            }
        }
        let plan = Self {
            attr,
            actions,
            path,
            _argv: argv,
            argv_ptrs,
            _envp: envp,
            envp_ptrs,
        };
        let mut plan = plan;
        let flags =
            (libc::POSIX_SPAWN_SETEXEC | libc::POSIX_SPAWN_CLOEXEC_DEFAULT) as libc::c_short;
        // SAFETY: the objects were initialized above.
        let ok = unsafe {
            libc::posix_spawnattr_setflags(&mut plan.attr, flags) == 0
                && (!disclaim || responsibility_spawnattrs_setdisclaim(&mut plan.attr, 1) == 0)
                && (0..3)
                    .all(|fd| posix_spawn_file_actions_addinherit_np(&mut plan.actions, fd) == 0)
        };
        ok.then_some(plan)
    }

    /// In the forked child: replace this process with the program. Returns
    /// only on failure.
    fn exec(&self) -> std::io::Error {
        let mut pid: libc::pid_t = 0;
        // SAFETY: every pointer refers to memory owned by the plan, which the
        // child's copy of the parent's memory keeps alive.
        let rc = unsafe {
            libc::posix_spawn(
                &mut pid,
                self.path.as_ptr(),
                &self.actions,
                &self.attr,
                self.argv_ptrs.as_ptr(),
                self.envp_ptrs.as_ptr(),
            )
        };
        std::io::Error::from_raw_os_error(rc)
    }
}

/// Make `cmd` start in its own session with the file-size and core limits
/// and, unless `how` is [`Spawn::Scripting`], as its own responsible process,
/// with only its standard streams open. Called last, once the command's
/// environment is final. Without a plan (a program that cannot be found),
/// only the session and limits apply and the start fails as it would anyway.
pub(crate) fn prepare(cmd: &mut tokio::process::Command, how: Spawn) {
    if how == Spawn::Direct {
        return;
    }
    let plan = ExecPlan::new(cmd.as_std(), how == Spawn::Caged);
    // SAFETY: the closure runs in the forked child before exec and makes only
    // system calls (setsid, setrlimit, posix_spawn); the plan was built before
    // the fork.
    unsafe {
        cmd.pre_exec(move || {
            libc::setsid();
            let fsize = libc::rlimit {
                rlim_cur: 20 * 1024 * 1024 * 1024,
                rlim_max: 20 * 1024 * 1024 * 1024,
            };
            libc::setrlimit(libc::RLIMIT_FSIZE, &fsize);
            let nocore = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            libc::setrlimit(libc::RLIMIT_CORE, &nocore);
            match &plan {
                Some(p) => Err(p.exec()),
                None => Ok(()),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox_exec() -> bool {
        Path::new("/usr/bin/sandbox-exec").exists()
    }

    /// A child started as [`Spawn::Caged`] is its own responsible process;
    /// a direct one is not, so the test tells them apart.
    #[tokio::test]
    async fn a_caged_child_is_its_own_responsible_process() {
        for (how, own) in [(Spawn::Caged, true), (Spawn::Direct, false)] {
            let mut cmd = tokio::process::Command::new("/bin/sleep");
            cmd.arg("2").kill_on_drop(true);
            prepare(&mut cmd, how);
            let child = cmd.spawn().unwrap();
            let pid = child.id().unwrap() as libc::pid_t;
            let responsible = responsible_pid(pid);
            assert_eq!(responsible == pid, own, "{how:?}: {pid} -> {responsible}");
            drop(child);
        }
    }

    /// The same through sandbox-exec, as every caged command starts.
    #[tokio::test]
    async fn a_sandboxed_child_is_its_own_responsible_process() {
        if !sandbox_exec() {
            return;
        }
        let mut cmd = tokio::process::Command::new("/usr/bin/sandbox-exec");
        cmd.args(["-p", "(version 1)(allow default)", "/bin/sleep", "2"])
            .kill_on_drop(true);
        prepare(&mut cmd, Spawn::Caged);
        let child = cmd.spawn().unwrap();
        let pid = child.id().unwrap() as libc::pid_t;
        // sandbox-exec replaces itself with sleep in the same process.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(responsible_pid(pid), pid);
    }

    /// Only the standard streams reach the child; the environment and the
    /// folder set on the command still apply.
    #[tokio::test]
    async fn a_caged_child_gets_its_environment_and_no_other_descriptor() {
        use std::os::fd::AsRawFd;
        let t = tempfile::tempdir().unwrap();
        let open = std::fs::File::open("/etc/hosts").unwrap();
        // SAFETY: clearing close-on-exec on a descriptor this test owns.
        unsafe {
            let fd = open.as_raw_fd();
            let flags = libc::fcntl(fd, libc::F_GETFD);
            libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC);
        }
        let script = format!(
            "test -e /dev/fd/{} && echo LEAKED; echo \"$FL_PROBE\"; pwd -P",
            open.as_raw_fd()
        );
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.args(["-c", &script])
            .env("FL_PROBE", "kept")
            .env_remove("HOME")
            .current_dir(t.path())
            .stdout(std::process::Stdio::piped());
        prepare(&mut cmd, Spawn::Caged);
        let out = cmd.output().await.unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!text.contains("LEAKED"), "{text}");
        assert!(text.contains("kept"), "{text}");
        let real = std::fs::canonicalize(t.path()).unwrap();
        assert!(text.contains(real.to_str().unwrap()), "{text}");
    }

    /// A process that left its session and was adopted by launchd still
    /// carries its command's mark and is stopped with it; one of another
    /// command is not.
    #[test]
    fn a_detached_process_is_stopped_with_its_command() {
        if !sandbox_exec() {
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let alive = |name: &str| t.path().join(name);
        let start = |mark: &CageMark, name: &str| {
            let profile = format!("(version 1)(allow default)\n{}", mark.rule());
            let script = format!(
                "perl -MPOSIX -e 'POSIX::setsid(); fork && exit; open(F, \">\", \"{}\"); \
                 print F $$; close F; sleep 30'",
                alive(name).display()
            );
            std::process::Command::new("/usr/bin/sandbox-exec")
                .args(["-p", &profile, "/bin/sh", "-c", &script])
                .status()
                .unwrap();
        };
        let (mine, other) = (CageMark::new(), CageMark::new());
        start(&mine, "mine");
        start(&other, "other");
        let pid_of = |name: &str| -> libc::pid_t {
            for _ in 0..50 {
                if let Ok(s) = std::fs::read_to_string(alive(name)) {
                    if let Ok(p) = s.trim().parse() {
                        return p;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            panic!("{name} did not start");
        };
        let (p_mine, p_other) = (pid_of("mine"), pid_of("other"));
        let running = |p: libc::pid_t| unsafe { libc::kill(p, 0) } == 0;
        assert!(running(p_mine) && running(p_other));
        assert!(stop_command(None, Some(&mine)) >= 1);
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(
            !running(p_mine),
            "the detached process outlived its command"
        );
        assert!(running(p_other), "another command's process was stopped");
        stop_command(None, Some(&other));
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!running(p_other));
    }

    /// Marks are unique and name the app's process.
    #[test]
    fn marks_name_the_command_and_the_app() {
        let (a, b) = (CageMark::new(), CageMark::new());
        assert_ne!(a, b);
        let rule = a.rule();
        assert!(rule.contains(MARK_ALL) && rule.contains(a.name()));
        assert!(rule.contains(&app_mark(std::process::id())));
        assert!(!rule.contains(MARK_PROBE));
    }
}
