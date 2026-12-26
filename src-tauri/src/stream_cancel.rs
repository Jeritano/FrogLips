//! Shared per-op cancellation tokens for streaming chat backends.
//!
//! The native (mistralrs) chat stream and the custom/OpenRouter SSE stream
//! both run a long `recv`/`next` loop that, without cancellation, keeps
//! generating (native: to `max_tokens`) or keeps draining the HTTP body
//! (custom: to the 180s timeout) after the user hits Stop or navigates away —
//! wasted GPU / bandwidth. This registry, keyed by the frontend-minted
//! `op_id`, lets the `*_cancel(op_id)` IPC fire a token the stream loop is
//! racing via `tokio::select!`. Mirrors the image engine's per-op token map.
//! (2026-05-30)

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use tokio_util::sync::CancellationToken;

fn registry() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static REG: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Ids stopped before their stream registered. Ids are never reused, and only
/// the latest few are kept, so one stopped after it finished does no harm.
static EARLY: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
const MAX_EARLY: usize = 64;

/// Mint (or reuse) the cancellation token for `op_id`. It is already cancelled
/// when the Stop arrived before the stream started.
pub fn register(op_id: &str) -> CancellationToken {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = map.get(op_id) {
        return t.clone();
    }
    let t = CancellationToken::new();
    let mut early = EARLY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(i) = early.iter().position(|id| id == op_id) {
        early.remove(i);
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

/// Fire the token for `op_id`. Returns `true` when an op was pending; an
/// unknown id is remembered for [`register`] and returns `false`.
pub fn cancel(op_id: &str) -> bool {
    let map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = map.get(op_id) {
        t.cancel();
        return true;
    }
    let mut early = EARLY.lock().unwrap_or_else(|e| e.into_inner());
    if early.len() >= MAX_EARLY {
        early.pop_front();
    }
    early.push_back(op_id.to_string());
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_before_the_stream_starts_is_kept() {
        assert!(!cancel("test-only/early"));
        assert!(CancelGuard::new("test-only/early").token().is_cancelled());
        // Used once, and it touches no other stream.
        assert!(!CancelGuard::new("test-only/early").token().is_cancelled());
        assert!(!CancelGuard::new("test-only/other").token().is_cancelled());
    }
}
