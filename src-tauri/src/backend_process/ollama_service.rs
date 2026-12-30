//! The Ollama service Froglips starts keeps running after the app quits, and
//! it keeps the proxy it was started with. A record beside the settings file
//! names the process and the proxy it got, so a later launch or a later proxy
//! choice can tell whether the service running now is that one and still uses
//! the proxy in effect, and restart it when it does not. A service Froglips did
//! not start is never stopped.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::process::Command;

/// Serializes starting and restarting the service, so two of them never race
/// for the port and the record always names the one that got it.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How long a stopped service may take to exit and free its port.
const STOP_WAIT: Duration = Duration::from_secs(20);
/// How long a started service may take to listen.
const START_WAIT: Duration = Duration::from_secs(10);

/// The service Froglips started, as recorded when it started.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct Started {
    pid: u32,
    /// When the process started (seconds, microseconds), so a later process
    /// that reuses the id is not taken for it.
    start: (u64, u64),
    /// SHA-256 of the proxy URL it was given; none when it got no proxy. The
    /// URL itself is not kept here, since it may carry a password.
    proxy: Option<String>,
}

/// Whether the Ollama service running now is one Froglips started with the
/// proxy setting in effect.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct OllamaServiceStatus {
    /// Something accepts connections on the Ollama port.
    pub listening: bool,
    /// Froglips recorded starting a service.
    pub started_by_froglips: bool,
    /// The recorded process is still running.
    pub alive: bool,
    /// The recorded process is the `ollama` program.
    pub is_ollama: bool,
    /// The recorded process got the proxy in effect now (or none, when none is
    /// set). False while outbound is held: it has to wait like everything else.
    pub proxy_matches: bool,
    /// All of the above: the running service is ours and up to date.
    pub current: bool,
    /// A proxy is set (or outbound is held).
    pub proxy_set: bool,
    /// Why nothing but this Mac may be reached now, if outbound is held.
    pub held: Option<String>,
    /// Hash of the proxy in effect, so an answer given for one proxy setting is
    /// not reused for another. The URL itself is not sent, since it may carry a
    /// password.
    pub proxy_id: Option<String>,
    /// Why a chat with an Ollama Cloud model would not go through the proxy
    /// now, as a sentence for the user; `None` when it would, or no proxy is
    /// set. See [`cloud_bypass`].
    pub cloud_bypass: Option<String>,
}

/// Fill in the proxy fields of `s` and say why an Ollama Cloud chat through
/// the service listening now would not use the proxy. The service makes those
/// requests itself, with the proxy it was started with: only the service
/// Froglips started with the proxy in effect is known to use it.
pub(crate) fn with_cloud_route(
    mut s: OllamaServiceStatus,
    proxy_now: Option<&str>,
    held: Option<&str>,
) -> OllamaServiceStatus {
    s.proxy_set = proxy_now.is_some();
    s.held = held.map(str::to_string);
    s.proxy_id = fingerprint(proxy_now);
    s.cloud_bypass = cloud_bypass(&s);
    s
}

/// See [`OllamaServiceStatus::cloud_bypass`].
fn cloud_bypass(s: &OllamaServiceStatus) -> Option<String> {
    if let Some(reason) = &s.held {
        return Some(format!("nothing may leave this Mac yet. {reason}."));
    }
    if !s.proxy_set || (s.current && s.listening) {
        return None;
    }
    let ours = s.started_by_froglips && s.alive && s.is_ollama;
    Some(
        if !s.listening {
            "a proxy is set, but no Ollama service is running, so Froglips cannot tell \
             whether one would use the proxy. Start the model from Froglips, then try again."
        } else if ours {
            "a proxy is set, but the Ollama service Froglips started still has an earlier \
             proxy setting and has not restarted yet. Try again in a moment."
        } else {
            "a proxy is set, but the Ollama service running now was not started by Froglips \
             (for example it is the Ollama app), so it does not use the proxy and Ollama Cloud \
             requests would go out from your real IP address. Quit that Ollama service and \
             start the model from Froglips, or clear the proxy in the Privacy panel."
        }
        .to_string(),
    )
}

/// What [`restart_if_off_proxy`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Restart {
    /// No running service of ours: nothing to do.
    NotOurs,
    /// Ours, already on the proxy in effect.
    Current,
    /// Ours on another proxy: stopped and started again with this one.
    Restarted,
    /// Ours on another proxy: stopped, and not started again for this reason.
    Stopped(String),
}

/// Where the service lives and how it is started. Tests use their own.
pub(crate) struct Service {
    /// The record file.
    record: PathBuf,
    port: u16,
    /// File name of the program the recorded process must be.
    program: String,
    /// The start command, with the proxy environment it gets.
    command: Box<dyn Fn() -> Result<Command> + Send + Sync>,
}

impl Service {
    /// The real `ollama serve` on its usual port, recorded beside settings.json.
    pub(crate) fn real() -> Option<Self> {
        let settings = crate::settings::settings_path_for_diagnostics()?;
        Some(Self {
            record: record_path(&settings),
            port: super::OLLAMA_PORT,
            program: "ollama".to_string(),
            command: Box::new(|| {
                super::ollama_daemon_command(crate::settings::load_plain().ollama_keep_alive)
            }),
        })
    }
}

/// The record file beside `settings`.
pub(crate) fn record_path(settings: &Path) -> PathBuf {
    settings.with_file_name("ollama-service.json")
}

/// How a proxy URL is kept in the record.
fn fingerprint(proxy: Option<&str>) -> Option<String> {
    proxy.map(|p| {
        Sha256::digest(p.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    })
}

/// A running process, as the kernel reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Identity {
    exe: PathBuf,
    start: (u64, u64),
}

/// The running process `pid`, or `None` when there is none (an exited one
/// waiting to be reaped counts as none).
fn identity(pid: u32) -> Option<Identity> {
    crate::listener::identity(pid).map(|h| Identity {
        exe: h.exe,
        start: h.start,
    })
}

/// The status of the recorded service against the process running under its
/// id and the proxy in effect.
fn judge(
    record: Option<&Started>,
    running: Option<&Identity>,
    program: &str,
    proxy_now: Option<&str>,
) -> OllamaServiceStatus {
    let Some(record) = record else {
        return OllamaServiceStatus::default();
    };
    let alive = running.is_some_and(|r| r.start == record.start);
    let is_ollama =
        alive && running.is_some_and(|r| r.exe.file_name().is_some_and(|n| n == program));
    let proxy_matches = record.proxy == fingerprint(proxy_now);
    OllamaServiceStatus {
        listening: false,
        started_by_froglips: true,
        alive,
        is_ollama,
        proxy_matches,
        current: alive && is_ollama && proxy_matches,
        ..OllamaServiceStatus::default()
    }
}

fn read_record(path: &Path) -> Option<Started> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn write_record(path: &Path, record: &Started) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(record)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, path)
}

fn remove_record(path: &Path) {
    let _ = std::fs::remove_file(path);
}

async fn port_open(port: u16) -> bool {
    super::ollama_port_open(port).await
}

/// The proxy URL a start command passes on, if any.
fn proxy_given(cmd: &Command) -> Option<String> {
    cmd.as_std().get_envs().find_map(|(k, v)| {
        (k == "ALL_PROXY")
            .then(|| v.and_then(|v| v.to_str()).map(str::to_string))
            .flatten()
    })
}

/// Start the service detached and record it; the process it started, or
/// `None` when that exited at once. Callers hold [`LOCK`].
fn spawn_recorded(service: &Service) -> Result<Option<Started>> {
    let mut cmd = (service.command)()?;
    let proxy = proxy_given(&cmd);
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false)
        .spawn()
        .context("spawn `ollama serve` (is ollama installed?)")?;
    let Some(pid) = child.id() else {
        return Ok(None);
    };
    let Some(running) = identity(pid) else {
        // Exited at once, for example because another service took the port.
        return Ok(None);
    };
    let record = Started {
        pid,
        start: running.start,
        proxy: fingerprint(proxy.as_deref()),
    };
    if let Some(dir) = service.record.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = write_record(&service.record, &record) {
        crate::diagnostics::warn_with(
            "backend",
            "could not record the Ollama service Froglips started",
            serde_json::json!({ "error": e.to_string() }),
        );
    }
    Ok(Some(record))
}

/// Start the service when nothing listens on its port. Returns without
/// waiting for it to listen.
pub(crate) async fn start_if_closed(service: &Service) -> Result<()> {
    let _g = LOCK.lock().await;
    if port_open(service.port).await {
        return Ok(());
    }
    // One we started may not be listening yet. A second would exit on the
    // taken port and leave the record naming a dead process.
    if let Some(record) = read_record(&service.record) {
        let running = identity(record.pid);
        let s = judge(Some(&record), running.as_ref(), &service.program, None);
        if s.alive && s.is_ollama {
            return Ok(());
        }
    }
    spawn_recorded(service).map(|_| ())
}

/// Ask our process to quit and wait until it has exited and the port is free.
async fn stop(service: &Service, record: &Started) -> Result<()> {
    let ours = |r: &Identity| r.start == record.start;
    match identity(record.pid) {
        Some(r) if ours(&r) => {
            // SIGTERM lets it stop the model runners it started; a hard kill
            // would leave them holding memory and the port.
            // SAFETY: plain syscall on a process checked to be ours just now.
            unsafe {
                libc::kill(record.pid as libc::pid_t, libc::SIGTERM);
            }
        }
        _ => {}
    }
    let deadline = tokio::time::Instant::now() + STOP_WAIT;
    loop {
        let gone = identity(record.pid).is_none_or(|r| !ours(&r));
        if gone && !port_open(service.port).await {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(anyhow!(if gone {
                "the Ollama service Froglips started has stopped, but another program now \
                 listens on its port"
            } else {
                "the Ollama service Froglips started did not stop. Quit it, then try again"
            }));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// The running service against the record and the proxy in effect.
pub(crate) async fn status(service: &Service) -> OllamaServiceStatus {
    let record = read_record(&service.record);
    let running = record.as_ref().and_then(|r| identity(r.pid));
    let proxy = crate::net::proxy_url();
    let mut s = judge(
        record.as_ref(),
        running.as_ref(),
        &service.program,
        proxy.as_deref(),
    );
    s.listening = port_open(service.port).await;
    s
}

/// When the running service is ours and was started with another proxy than
/// the one in effect (or while outbound is held), stop it and start it again
/// with this one. Errors when it could not be stopped; it then still has the
/// old setting.
pub(crate) async fn restart_if_off_proxy(service: &Service) -> Result<Restart> {
    let _g = LOCK.lock().await;
    let Some(record) = read_record(&service.record) else {
        return Ok(Restart::NotOurs);
    };
    let running = identity(record.pid);
    let proxy = crate::net::proxy_url();
    let s = judge(
        Some(&record),
        running.as_ref(),
        &service.program,
        proxy.as_deref(),
    );
    if !(s.alive && s.is_ollama) {
        // It exited, or its id now belongs to another program.
        remove_record(&service.record);
        return Ok(Restart::NotOurs);
    }
    if s.proxy_matches {
        return Ok(Restart::Current);
    }
    stop(service, &record).await?;
    remove_record(&service.record);
    if let Err(reason) = crate::net::check_not_held() {
        return Ok(Restart::Stopped(reason));
    }
    let started = match spawn_recorded(service) {
        Ok(started) => started,
        Err(e) => return Ok(Restart::Stopped(format!("{e:#}"))),
    };
    // Restarted only when the process it started is the one listening.
    Ok(
        match came_up(service.port, started.as_ref(), START_WAIT).await {
            CameUp::Listening => Restart::Restarted,
            CameUp::Taken => Restart::Stopped(TAKEN.to_string()),
            CameUp::Exited => Restart::Stopped(EXITED.to_string()),
            CameUp::Late => {
                Restart::Stopped("the Ollama service did not start again in time".to_string())
            }
        },
    )
}

/// Why a restarted service was not used.
const TAKEN: &str = "another program took the Ollama port while the service Froglips \
                     started was stopped, so nothing is sent to it. Quit that program, \
                     then start the model again";

/// Why a restarted service is not running.
const EXITED: &str = "the Ollama service stopped right after it started. Start the model \
                      again";

/// How a service [`spawn_recorded`] started came up.
#[derive(Debug, PartialEq, Eq)]
enum CameUp {
    /// It holds the port.
    Listening,
    /// Another program holds the port.
    Taken,
    /// It exited, and nothing holds the port.
    Exited,
    /// It still runs, but nothing listened in time.
    Late,
}

/// Wait until `started` holds `port`, exits, or `wait` has passed, and say
/// which. Decided by process id and start time, never by the port alone.
async fn came_up(port: u16, started: Option<&Started>, wait: Duration) -> CameUp {
    let scan = || async move {
        tokio::task::spawn_blocking(move || crate::listener::listening_pids(port))
            .await
            .unwrap_or_default()
    };
    let alive = |s: &Started| identity(s.pid).is_some_and(|r| r.start == s.start);
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let pids = scan().await;
        let ours = started.filter(|s| alive(s));
        if ours.is_some_and(|s| pids.contains(&s.pid)) {
            return CameUp::Listening;
        }
        if ours.is_none() || tokio::time::Instant::now() >= deadline {
            // Look again, so a process that took the port just now is
            // counted as listening and not as another program.
            let pids = scan().await;
            let ours = started.filter(|s| alive(s));
            if ours.is_some_and(|s| pids.contains(&s.pid)) {
                return CameUp::Listening;
            }
            let other = pids.iter().any(|p| ours.is_none_or(|s| s.pid != *p));
            return if other || port_open(port).await {
                CameUp::Taken
            } else if ours.is_none() {
                CameUp::Exited
            } else {
                CameUp::Late
            };
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// [`restart_if_off_proxy`] for the real service, in the background, with the
/// outcome in the diagnostics log.
pub(crate) fn restart_in_background(why: &'static str) {
    tauri::async_runtime::spawn(async move {
        let Some(service) = Service::real() else {
            return;
        };
        match restart_if_off_proxy(&service).await {
            Ok(Restart::NotOurs | Restart::Current) => {}
            Ok(Restart::Restarted) => crate::diagnostics::info(
                "backend",
                &format!("restarted the Ollama service with the proxy setting in effect ({why})"),
            ),
            Ok(Restart::Stopped(reason)) => crate::diagnostics::warn_with(
                "backend",
                "stopped the Ollama service, which had another proxy setting",
                serde_json::json!({ "why": why, "reason": reason }),
            ),
            Err(e) => crate::diagnostics::warn_with(
                "backend",
                "the Ollama service has another proxy setting and could not be restarted",
                serde_json::json!({ "why": why, "error": e.to_string() }),
            ),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOR: &str = "socks5h://127.0.0.1:9050";

    fn started(proxy: Option<&str>) -> Started {
        Started {
            pid: 42,
            start: (100, 7),
            proxy: fingerprint(proxy),
        }
    }

    fn running(exe: &str, start: (u64, u64)) -> Identity {
        Identity {
            exe: PathBuf::from(exe),
            start,
        }
    }

    #[test]
    fn ollama_cloud_chats_go_ahead_only_through_our_service_on_the_proxy_in_effect() {
        let ollama = running("/opt/homebrew/bin/ollama", (100, 7));
        let listening = |s: OllamaServiceStatus| OllamaServiceStatus {
            listening: true,
            ..s
        };
        // Ours, on the proxy in effect: nothing in the way.
        let ours = listening(judge(
            Some(&started(Some(TOR))),
            Some(&ollama),
            "ollama",
            Some(TOR),
        ));
        let s = with_cloud_route(ours.clone(), Some(TOR), None);
        assert!(s.proxy_set && s.held.is_none() && s.cloud_bypass.is_none());
        assert_eq!(s.proxy_id, fingerprint(Some(TOR)));
        // No proxy: whichever service runs is fine.
        let other = listening(OllamaServiceStatus::default());
        let s = with_cloud_route(other.clone(), None, None);
        assert!(!s.proxy_set && s.proxy_id.is_none() && s.cloud_bypass.is_none());
        // A service Froglips did not start, such as the Ollama app.
        let why = with_cloud_route(other, Some(TOR), None)
            .cloud_bypass
            .unwrap();
        assert!(
            why.contains("not started by Froglips") && why.contains("real IP"),
            "{why}"
        );
        // Ours, but started with another proxy and not restarted yet.
        let stale = listening(judge(
            Some(&started(None)),
            Some(&ollama),
            "ollama",
            Some(TOR),
        ));
        let why = with_cloud_route(stale, Some(TOR), None)
            .cloud_bypass
            .unwrap();
        assert!(why.contains("earlier proxy setting"), "{why}");
        // Ours on paper, but nothing listens.
        let down = OllamaServiceStatus {
            listening: false,
            ..ours.clone()
        };
        let why = with_cloud_route(down, Some(TOR), None)
            .cloud_bypass
            .unwrap();
        assert!(why.contains("no Ollama service is running"), "{why}");
        // While outbound is held nothing goes, not even through our service.
        let s = with_cloud_route(ours, Some("socks5h://127.0.0.1:1"), Some("held for now"));
        assert_eq!(s.held.as_deref(), Some("held for now"));
        assert!(s.cloud_bypass.unwrap().contains("held for now"));
    }

    #[test]
    fn only_the_recorded_ollama_process_with_the_proxy_in_effect_is_current() {
        let ollama = running("/opt/homebrew/bin/ollama", (100, 7));
        let s = judge(
            Some(&started(Some(TOR))),
            Some(&ollama),
            "ollama",
            Some(TOR),
        );
        assert!(s.started_by_froglips && s.alive && s.is_ollama && s.proxy_matches && s.current);
        // Started without a proxy, and none is set: still current.
        assert!(judge(Some(&started(None)), Some(&ollama), "ollama", None).current);
        // The proxy changed, was turned off, or outbound is held.
        for now in [
            None,
            Some("socks5h://127.0.0.1:9150"),
            Some("socks5h://127.0.0.1:1"),
        ] {
            let s = judge(Some(&started(Some(TOR))), Some(&ollama), "ollama", now);
            assert!(s.alive && s.is_ollama && !s.proxy_matches && !s.current);
        }
        let s = judge(Some(&started(None)), Some(&ollama), "ollama", Some(TOR));
        assert!(!s.proxy_matches);
        // The id now belongs to a later process, or to another program.
        let later = running("/opt/homebrew/bin/ollama", (200, 0));
        let s = judge(Some(&started(Some(TOR))), Some(&later), "ollama", Some(TOR));
        assert!(!s.alive && !s.is_ollama && !s.current);
        let other = running("/usr/bin/python3", (100, 7));
        let s = judge(Some(&started(Some(TOR))), Some(&other), "ollama", Some(TOR));
        assert!(s.alive && !s.is_ollama && !s.current);
        // Exited, or never started by Froglips.
        assert!(!judge(Some(&started(None)), None, "ollama", None).alive);
        assert_eq!(
            judge(None, Some(&ollama), "ollama", None),
            Default::default()
        );
    }

    #[test]
    fn the_record_does_not_keep_the_proxy_url() {
        let url = "socks5h://user:secret@127.0.0.1:9050";
        let text = serde_json::to_string(&started(Some(url))).unwrap();
        assert!(!text.contains("secret") && !text.contains("9050"), "{text}");
    }

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir() -> Dir {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "froglips-ollama-service-test-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    const FAKE: &str = "backend_process::ollama_service::tests::fake_ollama_service";

    /// Stands in for `ollama serve` when this test binary is started by the
    /// tests below: writes the proxy it got, then listens until stopped (or,
    /// as asked, exits at once or waits before it listens).
    #[test]
    fn fake_ollama_service() {
        let (Ok(port), Ok(out)) = (
            std::env::var("FROGLIPS_FAKE_OLLAMA_PORT"),
            std::env::var("FROGLIPS_FAKE_OLLAMA_OUT"),
        ) else {
            return;
        };
        let proxy = std::env::var("ALL_PROXY").unwrap_or_default();
        if std::env::var_os("FROGLIPS_FAKE_OLLAMA_EXIT").is_some() {
            return;
        }
        // Never outlives a test that failed before stopping it.
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(120));
            std::process::exit(0);
        });
        if let Some(ms) = std::env::var("FROGLIPS_FAKE_OLLAMA_DELAY_MS")
            .ok()
            .and_then(|v| v.parse().ok())
        {
            std::thread::sleep(Duration::from_millis(ms));
        }
        std::fs::write(out, proxy).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", port.parse().unwrap())).unwrap();
        for conn in listener.incoming() {
            drop(conn);
        }
    }

    fn fake_service(dir: &Path, port: u16) -> Service {
        fake_service_with(dir, port, &[])
    }

    /// [`fake_service`] whose stand-in also gets `env`.
    fn fake_service_with(dir: &Path, port: u16, env: &[(&'static str, &'static str)]) -> Service {
        let exe = std::env::current_exe().unwrap();
        let program = exe.file_name().unwrap().to_string_lossy().into_owned();
        let out = dir.join("proxy-seen");
        let env = env.to_vec();
        Service {
            record: record_path(&dir.join("settings.json")),
            port,
            program,
            command: Box::new(move || {
                let mut cmd = super::super::ollama_daemon_command_with(exe.as_os_str(), None)?;
                cmd.args(["--exact", FAKE, "--nocapture", "--test-threads=1"])
                    .env("FROGLIPS_FAKE_OLLAMA_PORT", port.to_string())
                    .env("FROGLIPS_FAKE_OLLAMA_OUT", &out)
                    .envs(env.iter().copied());
                Ok(cmd)
            }),
        }
    }

    /// Stops the stand-ins a test started when dropped, also when the test
    /// fails: the first one, the one its record names now, and any copy of
    /// this test binary listening on its port. Each is signalled only while
    /// its process id still has the start time seen, so a process that took
    /// the id or the port since is left alone.
    #[cfg(target_os = "macos")]
    struct StandIns {
        port: u16,
        record: PathBuf,
        first: Started,
    }

    #[cfg(target_os = "macos")]
    impl StandIns {
        /// The stand-ins to stop, as (process id, start time).
        fn ours(&self) -> Vec<(u32, (u64, u64))> {
            let me = std::process::id();
            let this = std::env::current_exe().and_then(std::fs::canonicalize).ok();
            let mut out = vec![(self.first.pid, self.first.start)];
            out.extend(read_record(&self.record).map(|r| (r.pid, r.start)));
            for pid in crate::listener::listening_pids(self.port) {
                if let Some(id) = identity(pid) {
                    let exe = std::fs::canonicalize(&id.exe).ok();
                    if exe.is_some() && exe == this {
                        out.push((pid, id.start));
                    }
                }
            }
            out.retain(|(pid, _)| *pid != me);
            out.dedup();
            out
        }
    }

    #[cfg(target_os = "macos")]
    impl Drop for StandIns {
        fn drop(&mut self) {
            for (pid, start) in self.ours() {
                if identity(pid).is_some_and(|id| id.start == start) {
                    // SAFETY: plain syscall on a stand-in this test started.
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGTERM);
                    }
                }
            }
        }
    }

    /// A stand-in started on a free port and listening there, with its record
    /// and what stops it.
    #[cfg(target_os = "macos")]
    async fn running_stand_in(dir: &Path) -> (Service, Started, StandIns) {
        // Another test may take the free port first; the stand-in then exits.
        for _ in 0..5 {
            let service = fake_service(dir, free_port());
            remove_record(&service.record);
            start_if_closed(&service).await.unwrap();
            wait_listening(service.port).await;
            let Some(started) = read_record(&service.record) else {
                continue;
            };
            let stop = StandIns {
                port: service.port,
                record: service.record.clone(),
                first: started.clone(),
            };
            if crate::listener::listening_pids(service.port).contains(&started.pid) {
                return (service, started, stop);
            }
        }
        panic!("no free port held long enough");
    }

    async fn wait_listening(port: u16) {
        for _ in 0..100 {
            if port_open(port).await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the stand-in service never listened");
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_service_froglips_started_is_restarted_onto_a_new_proxy_setting() {
        let dir = temp_dir();
        let port = free_port();
        let service = fake_service(&dir.0, port);
        let seen = || std::fs::read_to_string(dir.0.join("proxy-seen")).unwrap_or_default();
        crate::net::set_proxy(None);
        start_if_closed(&service).await.unwrap();
        wait_listening(port).await;
        let first = read_record(&service.record).unwrap();
        let s = status(&service).await;
        assert!(s.listening && s.current, "{s:?}");
        assert_eq!(seen(), "");
        // Nothing to do while the setting is the one it started with.
        assert_eq!(
            restart_if_off_proxy(&service).await.unwrap(),
            Restart::Current
        );
        assert_eq!(read_record(&service.record).unwrap(), first);

        // The user sets a proxy: the old process goes, a new one gets the proxy.
        crate::net::set_proxy(Some(TOR.into()));
        assert!(!status(&service).await.proxy_matches);
        assert_eq!(
            restart_if_off_proxy(&service).await.unwrap(),
            Restart::Restarted
        );
        let second = read_record(&service.record).unwrap();
        assert_ne!(second.pid, first.pid);
        assert!(identity(first.pid).is_none_or(|r| r.start != first.start));
        assert_eq!(seen(), TOR);
        assert!(status(&service).await.current);

        // While outbound is held it stops and waits for the choice.
        crate::net::hold_outbound("settings could not be read");
        let got = restart_if_off_proxy(&service).await.unwrap();
        crate::net::resume_outbound();
        assert!(
            matches!(&got, Restart::Stopped(r) if r.starts_with("settings could not be read")),
            "{got:?}"
        );
        assert!(!port_open(port).await);
        assert_eq!(status(&service).await, OllamaServiceStatus::default());
        crate::net::set_proxy(None);
    }

    /// The guard stops only the stand-ins this test started: another
    /// program on the freed port, or under a reused id, is left alone.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_stand_in_guard_signals_only_its_own_stand_ins() {
        use crate::listener::test_support::listener;
        let dir = temp_dir();
        crate::net::set_proxy(None);
        let (service, started, stop) = running_stand_in(&dir.0).await;
        assert!(stop.ours().contains(&(started.pid, started.start)));
        // The stand-in goes; another program takes the freed port.
        // SAFETY: SIGTERM to the stand-in this test started.
        unsafe {
            libc::kill(started.pid as libc::pid_t, libc::SIGTERM);
        }
        for _ in 0..100 {
            if identity(started.pid).is_none() && !port_open(service.port).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let other = listener(service.port, Some("127.0.0.1"), None);
        let other_pid = other.0.id();
        assert!(stop.ours().iter().all(|(pid, _)| *pid != other_pid));
        drop(stop);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            identity(other_pid).is_some(),
            "the other program was signalled"
        );
        drop(other);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_started_service_counts_only_when_its_own_process_holds_the_port() {
        let dir = temp_dir();
        crate::net::set_proxy(None);
        let (service, started, _stop) = running_stand_in(&dir.0).await;
        let wait = Duration::from_millis(500);
        assert_eq!(
            came_up(service.port, Some(&started), wait).await,
            CameUp::Listening
        );
        // A live process that does not hold the port, or none at all, while
        // the stand-in holds it.
        let me = std::process::id();
        let other = Started {
            pid: me,
            start: identity(me).unwrap().start,
            proxy: None,
        };
        assert_eq!(
            came_up(service.port, Some(&other), wait).await,
            CameUp::Taken
        );
        assert_eq!(came_up(service.port, None, wait).await, CameUp::Taken);
        // A later process under the same id is not the one started.
        let earlier = Started {
            start: (started.start.0.saturating_sub(1), started.start.1),
            ..started.clone()
        };
        assert_eq!(
            came_up(service.port, Some(&earlier), wait).await,
            CameUp::Taken
        );
        // Nothing on the port: still starting, or gone.
        let free = free_port();
        assert_eq!(came_up(free, Some(&other), wait).await, CameUp::Late);
        assert_eq!(came_up(free, None, wait).await, CameUp::Exited);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_restarted_service_that_takes_a_while_to_listen_is_restarted() {
        let dir = temp_dir();
        crate::net::set_proxy(None);
        let (first, _, _stop) = running_stand_in(&dir.0).await;
        let slow = fake_service_with(
            &dir.0,
            first.port,
            &[("FROGLIPS_FAKE_OLLAMA_DELAY_MS", "2500")],
        );
        crate::net::set_proxy(Some(TOR.into()));
        let got = restart_if_off_proxy(&slow).await.unwrap();
        crate::net::set_proxy(None);
        assert_eq!(got, Restart::Restarted);
        assert_eq!(
            std::fs::read_to_string(dir.0.join("proxy-seen")).unwrap(),
            TOR
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_restarted_service_counts_even_when_its_record_cannot_be_written() {
        let dir = temp_dir();
        crate::net::set_proxy(None);
        let (service, _, _stop) = running_stand_in(&dir.0).await;
        let tmp = service.record.with_extension("json.tmp");
        std::fs::create_dir_all(tmp.join("blocked")).unwrap();
        crate::net::set_proxy(Some(TOR.into()));
        let got = restart_if_off_proxy(&service).await.unwrap();
        crate::net::set_proxy(None);
        assert_eq!(got, Restart::Restarted);
        assert!(read_record(&service.record).is_none());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_restarted_service_that_exits_at_once_says_so_without_waiting() {
        let dir = temp_dir();
        crate::net::set_proxy(None);
        let (first, _, _stop) = running_stand_in(&dir.0).await;
        let quits = fake_service_with(&dir.0, first.port, &[("FROGLIPS_FAKE_OLLAMA_EXIT", "1")]);
        crate::net::set_proxy(Some(TOR.into()));
        let began = std::time::Instant::now();
        let got = restart_if_off_proxy(&quits).await.unwrap();
        crate::net::set_proxy(None);
        assert_eq!(got, Restart::Stopped(EXITED.to_string()));
        assert!(began.elapsed() < START_WAIT / 2, "{:?}", began.elapsed());
        assert!(!port_open(first.port).await);
    }

    #[tokio::test]
    async fn a_service_froglips_did_not_start_is_left_alone() {
        let dir = temp_dir();
        // The record names a live process that is not `ollama`: this test.
        let me = std::process::id();
        let record = Started {
            pid: me,
            start: identity(me).map(|r| r.start).unwrap_or_default(),
            proxy: None,
        };
        let service = Service {
            record: record_path(&dir.0.join("settings.json")),
            port: free_port(),
            program: "ollama".to_string(),
            command: Box::new(|| Err(anyhow!("must not start"))),
        };
        write_record(&service.record, &record).unwrap();
        crate::net::set_proxy(Some(TOR.into()));
        assert_eq!(
            restart_if_off_proxy(&service).await.unwrap(),
            Restart::NotOurs
        );
        crate::net::set_proxy(None);
        // Forgotten, not signalled: this process is still here to check.
        assert!(read_record(&service.record).is_none());
        // No record at all: nothing to do.
        assert_eq!(
            restart_if_off_proxy(&service).await.unwrap(),
            Restart::NotOurs
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_service_still_coming_up_is_not_started_twice() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = temp_dir();
        let spawned = std::sync::Arc::new(AtomicUsize::new(0));
        let count = spawned.clone();
        // Never listens, like a service in its first second.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let service = Service {
            record: record_path(&dir.0.join("settings.json")),
            port,
            program: "sleep".to_string(),
            command: Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                let mut cmd = Command::new("/bin/sleep");
                cmd.arg("30");
                Ok(cmd)
            }),
        };
        start_if_closed(&service).await.unwrap();
        start_if_closed(&service).await.unwrap();
        let record = read_record(&service.record).unwrap();
        // SAFETY: the sleep process this test started just above.
        unsafe {
            libc::kill(record.pid as libc::pid_t, libc::SIGKILL);
        }
        assert_eq!(spawned.load(Ordering::SeqCst), 1);
    }
}
