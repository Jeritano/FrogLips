//! Persistent on-disk logging via `tracing`.
//!
//! Initializes daily log files, `app.<date>.log` in `~/.local-llm-app/`: the
//! last 5 are kept, with no size cap. Non-panic failures previously vanished on
//! restart (`eprintln!` only); now every `diagnostics` emission is also
//! durably recorded here. The in-webview event stream is kept additively.

use std::path::PathBuf;
use std::sync::OnceLock;

use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::EnvFilter;

/// Keeps the non-blocking writer's worker thread alive for the process
/// lifetime. Dropping the guard would flush and stop logging.
static GUARD: OnceLock<WorkerGuard> = OnceLock::new();

/// Directory holding `app.log` (and siblings). Same base as the DB / crash log.
fn log_dir() -> Option<PathBuf> {
    let base = crate::util::app_state_dir().ok()?;
    std::fs::create_dir_all(&base).ok()?;
    // Restrict the runtime dir to 0700 so the rolling app.<date>.log / diag.log
    // (created with default perms) and the DB aren't readable by other local
    // users. crash.log is 0600 per-file; settings.json and secrets.json live in
    // the config dir and are written 0600 by settings.rs.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700));
    }
    Some(base)
}

/// Base path in the runtime dir used to locate sibling files (diag.log). The
/// rolling appender itself writes `app.<date>.log`; see [`current_log_file`].
pub fn log_path() -> Option<PathBuf> {
    log_dir().map(|d| d.join("app.log"))
}

/// The newest rolling log file in `dir`: `app.<date>.log` written by the daily
/// appender (or a legacy plain `app.log`), chosen by modification time.
fn newest_log_in(dir: &std::path::Path) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| {
            let n = e.file_name();
            let n = n.to_string_lossy();
            n == "app.log" || (n.starts_with("app.") && n.ends_with(".log"))
        })
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            if !m.is_file() {
                return None;
            }
            Some((m.modified().ok()?, e.path()))
        })
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)))
        .map(|(_, p)| p)
}

/// Path of the log file the appender is currently writing.
pub fn current_log_file() -> Option<PathBuf> {
    newest_log_in(&log_dir()?)
}

/// Initialize the rolling on-disk logger. Idempotent — only the first call
/// installs a subscriber; later calls are no-ops. Safe to call before the
/// Tauri app is built. Returns silently if the home directory is unavailable.
pub fn init() {
    if GUARD.get().is_some() {
        return;
    }
    let Some(dir) = log_dir() else { return };

    // Daily rotation keeps each file bounded; `max_log_files` caps total
    // retention so the directory can't grow without limit.
    let appender = tracing_appender::rolling::Builder::new()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("app")
        .filename_suffix("log")
        .max_log_files(5)
        .build(&dir);
    let appender = match appender {
        Ok(a) => a,
        Err(_) => return,
    };

    let (non_blocking, guard) = tracing_appender::non_blocking(appender);
    let _ = GUARD.set(guard);

    // Default to INFO; honour RUST_LOG if the developer sets it.
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(non_blocking)
        .with_ansi(false)
        .with_target(true)
        .try_init();
}

/// Read the tail of the newest log file, capped at `max_bytes`. Returns an
/// empty string when no log exists. Used by the diagnostics bundle exporter.
pub fn read_tail(max_bytes: usize) -> String {
    let Some(path) = current_log_file() else {
        return String::new();
    };
    let Ok(data) = std::fs::read(&path) else {
        return String::new();
    };
    let start = data.len().saturating_sub(max_bytes);
    String::from_utf8_lossy(&data[start..]).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newest_log_picks_dated_rolling_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("diag.log"), "frontend").unwrap();
        std::fs::write(dir.path().join("app.2026-12-18.log"), "older").unwrap();
        // Ensure a strictly newer mtime for the second file.
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.path().join("app.2026-12-19.log"), "newest").unwrap();
        let got = newest_log_in(dir.path()).expect("a log file");
        assert_eq!(got.file_name().unwrap(), "app.2026-12-19.log");
    }

    #[test]
    fn newest_log_none_when_no_app_log() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("diag.log"), "frontend").unwrap();
        assert!(newest_log_in(dir.path()).is_none());
    }
}
