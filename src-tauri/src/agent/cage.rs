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

/// The name the profile of a model server refuses besides its marks, which
/// tells its processes from an agent command's.
const MARK_SERVER: &str = "com.joseph.froglips.cage.server";

/// The profile rule that marks a model server's processes.
pub(crate) fn server_rule() -> String {
    format!("(deny mach-lookup (global-name \"{MARK_SERVER}\"))\n")
}

/// Whether `pid` runs in the sandbox of an agent command or a model server.
pub(crate) fn is_caged(pid: u32) -> bool {
    libc::pid_t::try_from(pid).is_ok_and(|p| carries(p, MARK_ALL))
}

/// Whether `pid` belongs to a model server this app started.
pub(crate) fn is_model_server(pid: u32) -> bool {
    libc::pid_t::try_from(pid).is_ok_and(|p| ours(p) && carries(p, MARK_SERVER))
}

/// Whether `pid` belongs to a command, background task or other caged child
/// this app started for the agent, and not to a model server.
pub(crate) fn is_agents_own(pid: u32) -> bool {
    libc::pid_t::try_from(pid).is_ok_and(|p| ours(p) && !carries(p, MARK_SERVER))
}

/// Whether `pid` runs in a sandbox this running copy of the app made.
fn ours(pid: libc::pid_t) -> bool {
    carries(pid, &app_mark(std::process::id()))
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

/// How long one stop keeps looking for processes that keep starting others.
const STOP_WITHIN: std::time::Duration = std::time::Duration::from_secs(3);
/// A stop ends after this many looks in a row find nothing, the last one at
/// every process; they are a moment apart, so a start under way has ended.
const QUIET_LOOKS: usize = 2;

/// Whether process `pid` is gone.
fn gone(pid: libc::pid_t) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    let failed = unsafe { libc::kill(pid, 0) } != 0;
    failed && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

/// Stop every process `pick` picks, unless `keep` (given the process ids of
/// the same look) then keeps it. Each one picked is frozen at once, so it
/// cannot start another while `keep` looks at it; one kept goes on, the
/// others are killed at the end. A look that stops none and sees no new
/// process vanish before it was checked (one that keeps starting a new
/// process and exiting is always running somewhere) is quiet; looking ends
/// after [`QUIET_LOOKS`] quiet looks in a row, the last at every process, or
/// after [`STOP_WITHIN`]. The first look is at every process, the others only
/// at processes not seen before. Returns how many were stopped.
fn stop_marked(
    pick: &dyn Fn(libc::pid_t) -> bool,
    keep: &dyn Fn(libc::pid_t, &[libc::pid_t]) -> bool,
) -> usize {
    use std::collections::HashSet;
    let started = std::time::Instant::now();
    let mut frozen: HashSet<libc::pid_t> = HashSet::new();
    let mut kept: HashSet<libc::pid_t> = HashSet::new();
    let mut clear: HashSet<libc::pid_t> = HashSet::new();
    let mut quiet = 0;
    let mut first = true;
    while started.elapsed() < STOP_WITHIN {
        let every = first || quiet + 1 == QUIET_LOOKS;
        first = false;
        let pids = all_pids();
        let mut calm = true;
        for &p in &pids {
            let seen = clear.contains(&p);
            if frozen.contains(&p) || kept.contains(&p) || (seen && !every) {
                continue;
            }
            if pick(p) {
                // SAFETY: SIGSTOP to a process that carries the mark.
                unsafe { libc::kill(p, libc::SIGSTOP) };
                if keep(p, &pids) {
                    // SAFETY: SIGCONT to the process frozen just above.
                    unsafe { libc::kill(p, libc::SIGCONT) };
                    kept.insert(p);
                } else {
                    frozen.insert(p);
                    calm = false;
                }
            } else if !seen && gone(p) {
                calm = false;
            } else {
                clear.insert(p);
            }
        }
        quiet = if calm { quiet + 1 } else { 0 };
        if quiet >= QUIET_LOOKS {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let mut stopped = 0;
    for p in frozen {
        // A frozen process cannot exit on its own, so the id is still its.
        // SAFETY: SIGKILL to a process id; one already gone is fine.
        if unsafe { libc::kill(p, libc::SIGKILL) } == 0 {
            stopped += 1;
        }
    }
    stopped
}

/// Stop every process that carries `name`.
fn stop_carrying(name: &str) -> usize {
    stop_marked(&|p| carries(p, name), &|_, _| false)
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

/// Set from the moment an app update is about to be unpacked until the app
/// restarts: no sandboxed child is started then.
static PAUSED_FOR_UPDATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What is said in place of starting a sandboxed child then.
pub(crate) const UPDATE_PAUSE_NOTE: &str = "Froglips is installing an update, so nothing was \
started. Commands and model servers run again once Froglips has restarted; quit and reopen it \
if it does not restart by itself";

/// Before an app update is unpacked: from now on no sandboxed child is
/// started ([`prepare_with`] refuses). Those running are stopped with
/// [`stop_all`].
pub fn pause_for_update() {
    PAUSED_FOR_UPDATE.store(true, Ordering::SeqCst);
}

/// After an update that was not installed: sandboxed children start again.
pub fn resume_after_update() {
    PAUSED_FOR_UPDATE.store(false, Ordering::SeqCst);
}

/// Stop every caged process this app started. Returns how many there were.
pub fn stop_all() -> usize {
    stop_carrying(&app_mark(std::process::id()))
}

/// Stop caged processes whose app is no longer running (left over after a
/// crash), among those `also` picks. Those of a running copy of the app go
/// on.
fn stop_orphans(also: &dyn Fn(libc::pid_t) -> bool) -> usize {
    let me = std::process::id() as libc::pid_t;
    stop_marked(&|p| also(p) && carries(p, MARK_ALL), &|p, pids| {
        pids.iter()
            .chain(std::iter::once(&me))
            .any(|&owner| owner != p && carries(p, &app_mark(owner as u32)))
    })
}

/// When the app starts: stop caged processes left over after a crash.
pub fn stop_orphans_at_start() {
    let n = stop_orphans(&|_| true);
    if n > 0 {
        crate::diagnostics::warn_with(
            "shell",
            "stopped sandboxed processes left over from an earlier run of the app",
            serde_json::json!({ "count": n }),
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
// SAFETY: as for Send; nothing writes to it once it is built.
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

/// What a caged child's environment starts from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EnvBase {
    /// The app's own environment, with the command's changes.
    App,
    /// Only the variables the command sets (it cleared the environment).
    Cleared,
}

/// The environment `cmd` gives its child, starting from `base`.
fn child_env(cmd: &std::process::Command, base: EnvBase) -> Vec<(OsString, OsString)> {
    let mut env: std::collections::BTreeMap<OsString, OsString> = match base {
        EnvBase::App => std::env::vars_os().collect(),
        EnvBase::Cleared => Default::default(),
    };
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
    fn new(cmd: &std::process::Command, disclaim: bool, base: EnvBase) -> Option<Self> {
        let env = child_env(cmd, base);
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
/// arguments and environment are final; the environment starts from the
/// app's own. Refused while an app update is installed (see
/// [`pause_for_update`]).
pub(crate) fn prepare(cmd: &mut tokio::process::Command, how: Spawn) -> std::io::Result<()> {
    prepare_with(cmd, how, EnvBase::App)
}

/// [`prepare`] for a command whose environment starts from `base`. A
/// command that cannot be started this way (its program is found only
/// through a relative `PATH` folder, or an argument holds a NUL) is refused
/// rather than started with the app's permissions.
pub(crate) fn prepare_with(
    cmd: &mut tokio::process::Command,
    how: Spawn,
    base: EnvBase,
) -> std::io::Result<()> {
    if how == Spawn::Direct {
        return Ok(());
    }
    if PAUSED_FOR_UPDATE.load(Ordering::SeqCst) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            UPDATE_PAUSE_NOTE,
        ));
    }
    let plan = ExecPlan::new(cmd.as_std(), how == Spawn::Caged, base).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!(
                "{} was not started: it must be found in a full folder path on PATH \
                 (relative PATH folders are not searched) and its arguments and \
                 variables may not hold a NUL character",
                cmd.as_std().get_program().to_string_lossy()
            ),
        )
    })?;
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
            Err(plan.exec())
        });
    }
    Ok(())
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
            prepare(&mut cmd, how).unwrap();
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
        prepare(&mut cmd, Spawn::Caged).unwrap();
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
        prepare(&mut cmd, Spawn::Caged).unwrap();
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
        // SAFETY: signal 0 only asks whether the process exists.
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

    /// Starts `script` with sh in a sandbox whose first rule is `mark_rule`.
    fn start_marked(mark_rule: &str, script: &str) {
        let profile = format!("(version 1)(allow default)\n{mark_rule}");
        std::process::Command::new(super::super::shell::SANDBOX_EXEC)
            .args(["-p", &profile, "/bin/sh", "-c", script])
            .status()
            .unwrap();
    }

    /// How many running processes carry `name`, over a few looks.
    fn carrying(name: &str) -> usize {
        (0..5)
            .map(|_| all_pids().into_iter().filter(|&p| carries(p, name)).count())
            .sum()
    }

    /// A process that keeps starting a new process and exiting, with no
    /// pause or a short one, is stopped with its command: nothing carrying
    /// the mark runs afterwards and its log stops growing.
    #[test]
    fn a_process_that_keeps_moving_is_stopped_with_its_command() {
        if !sandbox_exec() || !Path::new("/usr/bin/perl").exists() {
            return;
        }
        let t = tempfile::tempdir().unwrap();
        for (i, pause) in ["0", "0.0002", "0.0005"].iter().enumerate() {
            let mark = CageMark::new();
            let log = t.path().join(format!("hop{i}.log"));
            // It ends by itself after 20 s should stopping fail.
            let script = format!(
                "/usr/bin/perl -e 'open(my $f, \">>\", \"{}\") or die; my ($n, $e) = (0, time + 20); \
                 while (time < $e) {{ select(undef, undef, undef, {pause}) if {pause}; \
                 syswrite($f, \".\") unless $n++ % 64; fork && exit }}' >/dev/null 2>&1 &",
                log.display()
            );
            start_marked(&mark.rule(), &script);
            std::thread::sleep(std::time::Duration::from_millis(300));
            let size = || std::fs::metadata(&log).map(|m| m.len()).unwrap_or(0);
            assert!(size() > 0, "pause {pause}: the process did not start");
            stop_command(None, Some(&mark));
            let before = size();
            std::thread::sleep(std::time::Duration::from_millis(300));
            let (after, left) = (size(), carrying(mark.name()));
            if after != before || left > 0 {
                for _ in 0..5 {
                    stop_command(None, Some(&mark));
                }
            }
            assert_eq!(left, 0, "pause {pause}: still running after its command");
            assert_eq!(
                after, before,
                "pause {pause}: kept working after its command"
            );
        }
    }

    /// At start, a caged process whose app is gone is stopped, also one
    /// that keeps moving; one of the running app stays.
    #[test]
    fn processes_left_by_an_app_that_is_gone_are_stopped_at_start() {
        if !sandbox_exec() || !Path::new("/usr/bin/perl").exists() {
            return;
        }
        let mut done = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let gone_app = done.id();
        done.wait().unwrap();
        let orphan = format!("{MARK_ALL}.run.{gone_app}.1");
        let orphan_rule = format!(
            "(deny mach-lookup (global-name \"{MARK_ALL}\") (global-name \"{}\") (global-name \"{orphan}\"))\n",
            app_mark(gone_app)
        );
        let hop = "/usr/bin/perl -e 'my $e = time + 20; while (time < $e) { fork && exit }' \
                   >/dev/null 2>&1 &";
        start_marked(&orphan_rule, hop);
        let ours = CageMark::new();
        start_marked(&ours.rule(), "/bin/sleep 20 >/dev/null 2>&1 &");
        std::thread::sleep(std::time::Duration::from_millis(200));
        let mine = |p: libc::pid_t| carries(p, &orphan) || carries(p, ours.name());
        stop_orphans(&mine);
        std::thread::sleep(std::time::Duration::from_millis(300));
        let left = carrying(&orphan);
        let kept = carrying(ours.name());
        stop_command(None, Some(&ours));
        if left > 0 {
            for _ in 0..5 {
                stop_marked(&|p| carries(p, &orphan), &|_, _| false);
            }
        }
        assert_eq!(left, 0, "a process of an app that is gone kept running");
        assert!(kept > 0, "a process of the running app was stopped");
    }

    /// A program found only through a relative `PATH` folder is refused,
    /// not started with the app's permissions; on a full folder path it
    /// starts. A cleared environment stays cleared.
    #[tokio::test]
    async fn only_programs_on_full_paths_start_caged() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir(dir.join("bin")).unwrap();
        let prog = dir.join("bin/fl-probe");
        std::fs::write(&prog, "#!/bin/sh\necho ran; env\n").unwrap();
        std::fs::set_permissions(&prog, std::fs::Permissions::from_mode(0o755)).unwrap();
        for how in [Spawn::Caged, Spawn::Scripting] {
            let mut cmd = tokio::process::Command::new("fl-probe");
            cmd.env("PATH", "bin").current_dir(&dir);
            let refused = prepare(&mut cmd, how).unwrap_err().to_string();
            assert!(refused.contains("relative PATH"), "{refused}");
        }
        let mut cmd = tokio::process::Command::new("fl-probe");
        cmd.env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", dir.join("bin").display()),
            )
            .env("FL_ONLY", "kept")
            .stdout(std::process::Stdio::piped());
        prepare_with(&mut cmd, Spawn::Caged, EnvBase::Cleared).unwrap();
        let out = cmd.output().await.unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            text.contains("ran") && text.contains("FL_ONLY=kept"),
            "{text}"
        );
        assert!(!text.contains("HOME="), "{text}");
    }

    /// Command services of automation tools and editors are refused to a caged
    /// process, and the services builds, signing and test tools use are not.
    #[test]
    fn command_services_of_other_programs_are_refused() {
        if !sandbox_exec() {
            return;
        }
        let profile = format!(
            "(version 1)(allow default)\n{}",
            super::super::shell::SESSION_RULES
        );
        let mut child = std::process::Command::new(super::super::shell::SANDBOX_EXEC)
            .args(["-p", &profile, "/bin/sleep", "20"])
            .spawn()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(400));
        let pid = child.id() as libc::pid_t;
        let refused = |name: &str| carries(pid, name);
        let commands = [
            "Hammerspoon",
            "Mjolnir",
            "git.felix.sketchybar",
            "/Applications/MacVim.app/Contents.VIM",
            "/applications/macvim.app.vim",
        ]
        .map(refused);
        let ordinary = [
            "com.apple.SecurityServer",
            "com.apple.trustd.agent",
            "com.apple.FSEvents",
            "com.apple.CoreSimulator.CoreSimulatorService",
            "com.apple.dt.xcodebuild",
            "org.chromium.Chromium.MachPortRendezvousServer.1",
            "org.mozilla.machname.1",
            "com.example.tests",
        ]
        .map(refused);
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(commands, [true; 5]);
        assert_eq!(ordinary, [false; 8]);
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
