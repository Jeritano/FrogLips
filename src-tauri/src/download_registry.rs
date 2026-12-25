//! Tracks in-flight HuggingFace model downloads so two downloaders never race
//! the same repo's `.incomplete` blobs.
//!
//! Two writers on the same repo reset each other's partial blobs. The MLX
//! server itself runs offline; the server-start path completes a partial
//! download with `pull_hf_model` first, and refuses to start a model whose
//! download is still in flight.
//!
//! `begin()` is a single-flight gate: it records the repo as downloading and
//! returns an RAII guard that clears it on drop (download finished, errored, or
//! was cancelled via `kill_on_drop`). `is_active()` lets the server-start path
//! refuse to start a model while its pull is in flight.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};

use once_cell::sync::Lazy;
use tokio::sync::Notify;

static ACTIVE: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

/// RAII marker returned by [`begin`]; removes the repo from the active set when
/// dropped. Held for the lifetime of a download (including across `.await`).
#[must_use = "drop the guard only when the download is finished"]
pub struct DownloadGuard(String);

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = ACTIVE.lock() {
            set.remove(&self.0);
        }
    }
}

/// Mark `repo_id` as downloading. Returns `None` if a download for that repo is
/// already in flight — the caller MUST refuse rather than start a second
/// downloader that would corrupt the in-flight one.
pub fn begin(repo_id: &str) -> Option<DownloadGuard> {
    let mut set = ACTIVE.lock().ok()?;
    if !set.insert(repo_id.to_string()) {
        return None; // already downloading
    }
    Some(DownloadGuard(repo_id.to_string()))
}

/// True if a HuggingFace download is currently in flight for `repo_id`.
pub fn is_active(repo_id: &str) -> bool {
    ACTIVE.lock().map(|s| s.contains(repo_id)).unwrap_or(false)
}

static STOPS: Lazy<Mutex<HashMap<String, Arc<Notify>>>> = Lazy::new(Default::default);

/// Run a download so [`stop`] can end it. Dropping `work` ends its program or
/// connection; what has arrived stays on disk, and a new try picks it up.
pub async fn stoppable<T>(
    id: &str,
    work: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    struct Forget<'a>(&'a str, Arc<Notify>);
    impl Drop for Forget<'_> {
        fn drop(&mut self) {
            let mut all = STOPS.lock().unwrap_or_else(|e| e.into_inner());
            if all.get(self.0).is_some_and(|n| Arc::ptr_eq(n, &self.1)) {
                all.remove(self.0);
            }
        }
    }
    let stop = Forget(id, Arc::new(Notify::new()));
    STOPS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.to_string(), stop.1.clone());
    tokio::select! {
        r = work => r,
        () = stop.1.notified() => Err(STOPPED.to_string()),
    }
}

/// What a stopped download reports.
pub const STOPPED: &str = "Download stopped. Start it again to continue where it left off.";

/// End the download started under `id`. False when there is none.
pub fn stop(id: &str) -> bool {
    let all = STOPS.lock().unwrap_or_else(|e| e.into_inner());
    all.get(id).map(|n| n.notify_one()).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_download_can_be_stopped() {
        assert!(!stop("test-only/none"));
        let id = "test-only/stop";
        let (r, stopped) = tokio::join!(
            stoppable(id, std::future::pending::<Result<(), String>>()),
            async { stop(id) }
        );
        assert!(stopped);
        assert_eq!(r.unwrap_err(), STOPPED);
        assert_eq!(stoppable(id, async { Ok(1) }).await, Ok(1));
        assert!(!stop(id));
    }

    #[test]
    fn single_flights_and_releases_on_drop() {
        // Unique repo id so this test can't collide with parallel tests that
        // share the process-global ACTIVE set.
        let repo = "test-only/download-registry-fixture-7B-4bit";
        assert!(!is_active(repo));

        let g = begin(repo).expect("first begin succeeds");
        assert!(is_active(repo));
        // A second concurrent begin is refused while the first guard lives.
        assert!(begin(repo).is_none());

        drop(g);
        // Dropping the guard clears the entry → a fresh download may start.
        assert!(!is_active(repo));
        assert!(begin(repo).is_some());
    }
}
