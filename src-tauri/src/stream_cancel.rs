//! Shared per-op cancellation tokens for streaming chat backends.
//!
//! The native (mistralrs) chat stream and the custom/OpenRouter SSE stream
//! both run a long `recv`/`next` loop that, without cancellation, keeps
//! generating (native: to `max_tokens`) or keeps draining the HTTP body
//! (custom: until the server goes quiet) after the user hits Stop or navigates away —
//! wasted GPU / bandwidth. This registry, keyed by the frontend-minted
//! `op_id`, lets the `*_cancel(op_id)` IPC fire a token the stream loop is
//! racing via `tokio::select!`. Mirrors the image engine's per-op token map.
//! (2026-05-30)

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

fn registry() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static REG: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Stops that arrived before their stream had registered, with the time.
fn early() -> &'static Mutex<HashMap<String, Instant>> {
    static EARLY: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    EARLY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// How long an early stop waits for its stream. One that never comes (the id
/// had just finished) is dropped at the next early stop after this.
const EARLY_STOP_KEPT: Duration = Duration::from_secs(60);

/// Mint (or reuse) the cancellation token for `op_id`. A stop that landed
/// before this gives a token that is already cancelled, so it is not lost.
pub fn register(op_id: &str) -> CancellationToken {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = map.get(op_id) {
        return t.clone();
    }
    let t = CancellationToken::new();
    if early()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(op_id)
        .is_some()
    {
        t.cancel();
    }
    map.insert(op_id.to_string(), t.clone());
    t
}

/// Remove the entry for `op_id` on terminal success/error so the map can't
/// leak. Safe to call for an unknown id.
pub fn release(op_id: &str) {
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(op_id);
}

/// RAII guard tying a token's lifetime to a scope. Registers on construction,
/// releases on Drop — so the registry entry can't leak even if the streaming
/// task panics or takes an early-return path between register and release.
/// Mirrors `gguf::InflightGuard`. (CORR-MED 2026-05-30)
pub struct CancelGuard {
    op_id: String,
    token: CancellationToken,
}

impl CancelGuard {
    /// Register `op_id` and hold its token for the guard's lifetime.
    pub fn new(op_id: &str) -> Self {
        Self {
            op_id: op_id.to_string(),
            token: register(op_id),
        }
    }

    /// Clone of the cancellation token for use in the stream loop's `select!`.
    pub fn token(&self) -> CancellationToken {
        self.token.clone()
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        release(&self.op_id);
    }
}

/// Fire the token for `op_id`, or remember the stop if its stream has not
/// registered yet. Returns `true` when a registered op was stopped.
pub fn cancel(op_id: &str) -> bool {
    // Held until the early stop is stored, so `register` sees one or the other.
    let map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = map.get(op_id) {
        t.cancel();
        return true;
    }
    let mut early = early().lock().unwrap_or_else(|e| e.into_inner());
    early.retain(|_, at| at.elapsed() < EARLY_STOP_KEPT);
    early.insert(op_id.to_string(), Instant::now());
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_before_the_stream_registers_still_stops_it() {
        assert!(!cancel("early-stop"));
        let guard = CancelGuard::new("early-stop");
        assert!(guard.token().is_cancelled());
        drop(guard);
        // Used up: the same id would start fresh.
        assert!(!register("early-stop").is_cancelled());
        assert!(cancel("early-stop"));
        release("early-stop");
    }
}
