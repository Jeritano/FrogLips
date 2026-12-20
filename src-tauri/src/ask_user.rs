//! Agent → user round-trip: the agent's `ask_user` tool registers a question
//! under an id it chose, the window that runs that agent shows it, and the
//! answer (or a refusal) comes back through a oneshot channel. Nothing is
//! broadcast, so another window never shows a question it does not own.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::oneshot;

const ASK_TIMEOUT_SECS: u64 = 600; // 10 min — well past human attention span

/// Longest question, hint and answer accepted, in bytes.
pub const MAX_QUESTION_BYTES: usize = 4096;
pub const MAX_HINT_BYTES: usize = 512;
pub const MAX_ANSWER_BYTES: usize = 16 * 1024;

/// `Some(answer)` = the user answered; `None` = the user declined or the run
/// that asked was stopped.
type Reply = Option<String>;

static PENDING: Lazy<Mutex<HashMap<String, oneshot::Sender<Reply>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Error text when the user chose not to answer; the caller matches on it.
pub const DECLINED: &str = "ask_user_declined";

fn valid_id(id: &str) -> bool {
    id.strip_prefix("ask-").is_some_and(|rest| {
        (8..=64).contains(&rest.len())
            && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

/// Register a question under `id` and return the receiver for its answer.
pub fn prepare(
    id: &str,
    question: &str,
    hint: Option<&str>,
) -> Result<oneshot::Receiver<Reply>, String> {
    if !valid_id(id) {
        return Err("invalid question id".into());
    }
    if question.trim().is_empty() {
        return Err("question must not be empty".into());
    }
    if question.len() > MAX_QUESTION_BYTES {
        return Err("question too long".into());
    }
    if hint.is_some_and(|h| h.len() > MAX_HINT_BYTES) {
        return Err("hint too long".into());
    }
    let (tx, rx) = oneshot::channel();
    let mut pending = PENDING.lock();
    if pending.contains_key(id) {
        return Err("a question with this id is already waiting".into());
    }
    pending.insert(id.to_string(), tx);
    Ok(rx)
}

pub async fn await_reply(rx: oneshot::Receiver<Reply>, id: &str) -> Result<String, String> {
    let reply = tokio::time::timeout(Duration::from_secs(ASK_TIMEOUT_SECS), rx)
        .await
        .map_err(|_| {
            PENDING.lock().remove(id);
            "ask_user timed out (10 min)".to_string()
        })?
        .map_err(|e| {
            PENDING.lock().remove(id);
            format!("ask_user channel closed: {e}")
        })?;
    let answer = reply.ok_or_else(|| DECLINED.to_string())?;
    // Sec review M2: the user is trusted for INTENT (they typed the answer
    // into our modal), but the *content* of the answer can carry attacker-
    // influenced text — most commonly because the user pasted error output
    // or chat content from somewhere else. Scan + wrap before the answer
    // flows back into the agent loop so jailbreak phrases inside the
    // paste are flagged as DATA, not interpreted as instructions.
    let (wrapped, _findings) = crate::agent::injection_scan::scan_and_wrap(&answer);
    Ok(wrapped)
}

pub fn reply(id: &str, answer: String) -> Result<(), String> {
    if answer.len() > MAX_ANSWER_BYTES {
        return Err("answer too long".into());
    }
    let tx = PENDING
        .lock()
        .remove(id)
        .ok_or_else(|| "this question is no longer waiting for an answer".to_string())?;
    tx.send(Some(answer))
        .map_err(|_| "this question is no longer waiting for an answer".to_string())?;
    Ok(())
}

/// The user declined, or the run that asked stopped. Idempotent.
pub fn cancel(id: &str) {
    if let Some(tx) = PENDING.lock().remove(id) {
        let _ = tx.send(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // PENDING is process-global — serialize tests so a parallel runner
    // can't interleave id collisions or leak state between cases.
    use parking_lot::Mutex as PLMutex;
    static TEST_LOCK: PLMutex<()> = PLMutex::new(());

    #[test]
    fn prepare_rejects_empty_question() {
        let _g = TEST_LOCK.lock();
        let err = prepare("ask-aaaaaaaa01", "   ", None).unwrap_err();
        assert!(err.contains("must not be empty"));
    }

    #[test]
    fn prepare_rejects_oversized_question_and_hint() {
        let _g = TEST_LOCK.lock();
        let big = "x".repeat(MAX_QUESTION_BYTES + 1);
        assert!(prepare("ask-aaaaaaaa02", &big, None)
            .unwrap_err()
            .contains("too long"));
        let hint = "h".repeat(MAX_HINT_BYTES + 1);
        assert!(prepare("ask-aaaaaaaa03", "ok?", Some(&hint))
            .unwrap_err()
            .contains("hint too long"));
        // A hint at the limit is fine.
        let hint = "h".repeat(MAX_HINT_BYTES);
        let _rx = prepare("ask-aaaaaaaa04", "ok?", Some(&hint)).unwrap();
        cancel("ask-aaaaaaaa04");
    }

    #[test]
    fn prepare_rejects_bad_or_duplicate_ids() {
        let _g = TEST_LOCK.lock();
        for bad in ["", "ask-", "ask-short", "x-aaaaaaaaaa", "ask-aaaa aaaa"] {
            assert!(prepare(bad, "q?", None).is_err(), "{bad:?}");
        }
        let _rx = prepare("ask-dup0000001", "q?", None).unwrap();
        assert!(prepare("ask-dup0000001", "q2?", None)
            .unwrap_err()
            .contains("already waiting"));
        cancel("ask-dup0000001");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepare_reply_round_trips_the_answer() {
        let _g = TEST_LOCK.lock();
        let rx = prepare("ask-round00001", "ok?", None).unwrap();
        reply("ask-round00001", "yes please".into()).unwrap();
        drop(_g);
        let answer = await_reply(rx, "ask-round00001").await.unwrap();
        assert!(answer.contains("yes please"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancel_reports_a_decline_not_an_answer() {
        let _g = TEST_LOCK.lock();
        let rx = prepare("ask-decline001", "ok?", None).unwrap();
        cancel("ask-decline001");
        drop(_g);
        let err = await_reply(rx, "ask-decline001").await.unwrap_err();
        assert_eq!(err, DECLINED);
    }

    #[test]
    fn reply_on_unknown_or_cancelled_id_errors() {
        let _g = TEST_LOCK.lock();
        let err = reply("ask-notreal0001", "noop".into()).unwrap_err();
        assert!(err.contains("no longer waiting"));
        let _rx = prepare("ask-cancel0001", "cancel-me?", None).unwrap();
        cancel("ask-cancel0001");
        cancel("ask-cancel0001");
        let err = reply("ask-cancel0001", "late".into()).unwrap_err();
        assert!(err.contains("no longer waiting"));
    }

    #[test]
    fn reply_rejects_an_oversized_answer() {
        let _g = TEST_LOCK.lock();
        let _rx = prepare("ask-bigans0001", "q?", None).unwrap();
        let err = reply("ask-bigans0001", "a".repeat(MAX_ANSWER_BYTES + 1)).unwrap_err();
        assert!(err.contains("too long"));
        cancel("ask-bigans0001");
    }
}
