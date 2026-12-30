//! Tauri command layer. Each `#[tauri::command]` wrapper is a thin adapter
//! between the IPC boundary and a domain module; they're grouped here by
//! domain. The `generate_handler!` registration stays in `lib.rs::run()`.

use once_cell::sync::Lazy;
use regex::Regex;
use std::sync::Arc;

pub mod abliterate;
pub mod agent;
pub mod claude_skills;
pub mod data;
pub mod history;
pub mod huggingface;
pub mod llmpm;
pub mod maintenance;
pub mod mcp;
pub mod memory;
pub mod messaging;
pub mod misc;
pub mod models;
pub mod modelscope;
pub mod path_safety;
pub mod roundtable;
pub mod server;
pub mod updater;
pub mod workflow_skills;
pub mod workflows;

/* ── Shared handle types ── */

pub type ServerHandle = Arc<crate::backend_process::ServerState>;
pub type NativeHandle = crate::native_inference::SharedRuntime;

/* ── Input limits ── */
pub const MAX_MESSAGE_BYTES: usize = 1_048_576; // 1 MiB
pub const MAX_MEMORY_BYTES: usize = 16_384; // 16 KiB
pub const MAX_TITLE_LEN: usize = 200;
pub const MAX_TAGS_LEN: usize = 256;
pub const MAX_QUERY_LEN: usize = 256;
pub const MAX_EMBEDDING_DIMS: usize = 4096;
pub const MAX_RAG_NAME_LEN: usize = 128;
pub const MAX_RAG_QUERY_LEN: usize = 4096;

/// Hard cap on the JSON-encoded image payload per message. Generous enough to
/// hold 4 × 4 MiB PNGs at ~33% base64 overhead, but bounded so a malformed
/// IPC call can't blow up the SQLite row size budget.
pub const MAX_MESSAGE_IMAGES_BYTES: usize = 24 * 1024 * 1024;

/* ── Record checks shared by live writes and data import ── */

/// A message as accepted by `add_message`.
pub(crate) fn check_message(role: &str, content: &str, images: Option<&str>) -> Result<(), String> {
    if content.len() > MAX_MESSAGE_BYTES {
        return Err(format!("message exceeds {MAX_MESSAGE_BYTES} bytes"));
    }
    if !matches!(role, "system" | "user" | "assistant") {
        return Err(format!("invalid role: {role}"));
    }
    if let Some(j) = images {
        if j.len() > MAX_MESSAGE_IMAGES_BYTES {
            return Err(format!(
                "images payload exceeds {MAX_MESSAGE_IMAGES_BYTES} bytes"
            ));
        }
    }
    Ok(())
}

/// Longest model name stored with a conversation, message or speed sample.
pub const MAX_MODEL_NAME_BYTES: usize = 2048;

/// A model name as stored with a conversation, message or speed sample:
/// bounded and free of control characters. Shared by live writes and import.
pub(crate) fn check_model_name(model: Option<&str>) -> Result<(), String> {
    let Some(m) = model else { return Ok(()) };
    if m.len() > MAX_MODEL_NAME_BYTES {
        return Err(format!("model name exceeds {MAX_MODEL_NAME_BYTES} bytes"));
    }
    if m.chars().any(char::is_control) {
        return Err("model name contains a control character".into());
    }
    Ok(())
}

/// Cap on a message's provenance record.
pub const MAX_MESSAGE_PROVENANCE_BYTES: usize = 64 * 1024;

/// A record kept with a message, as a JSON object: on a user message, what it
/// held that the user did not type; on an assistant message, only whether the
/// reply's context held outside content (`outsideContext`).
pub(crate) fn check_provenance(role: &str, provenance: Option<&str>) -> Result<(), String> {
    let Some(j) = provenance else {
        return Ok(());
    };
    if role != "user" && role != "assistant" {
        return Err("only user and assistant messages carry a provenance record".into());
    }
    if j.len() > MAX_MESSAGE_PROVENANCE_BYTES {
        return Err(format!(
            "provenance record exceeds {MAX_MESSAGE_PROVENANCE_BYTES} bytes"
        ));
    }
    let Ok(serde_json::Value::Object(fields)) = serde_json::from_str::<serde_json::Value>(j) else {
        return Err("provenance record must be a JSON object".into());
    };
    if role == "assistant"
        && !fields
            .iter()
            .all(|(k, v)| k == "outsideContext" && v.is_boolean())
    {
        return Err(
            "an assistant message's record only says whether its context held outside content"
                .into(),
        );
    }
    Ok(())
}

/// A memory as accepted by `add_memory`; returns the trimmed content.
/// `has_conversation` says whether a conversation id accompanies it.
pub(crate) fn check_memory(
    content: &str,
    tags: &str,
    status: &str,
    scope: &str,
    project_root: Option<&str>,
    has_conversation: bool,
) -> Result<String, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("memory content empty".into());
    }
    if trimmed.len() > MAX_MEMORY_BYTES {
        return Err(format!("memory exceeds {MAX_MEMORY_BYTES} bytes"));
    }
    if !matches!(status, "active" | "pending" | "archived") {
        return Err(format!("invalid status: {status}"));
    }
    if !matches!(scope, "global" | "project" | "conversation") {
        return Err(format!("invalid scope: {scope}"));
    }
    if tags.len() > MAX_TAGS_LEN {
        return Err(format!("tags exceed {MAX_TAGS_LEN} chars"));
    }
    if tags.contains('\n') || tags.contains('\r') {
        return Err("tags must not contain newlines".into());
    }
    if let Some(pr) = project_root {
        if pr.len() > 4096 {
            return Err("project_root too long".into());
        }
    }
    if scope == "project" && project_root.is_none_or(|s| s.trim().is_empty()) {
        return Err("scope=project requires project_root".into());
    }
    if scope == "conversation" && !has_conversation {
        return Err("scope=conversation requires conversation_id".into());
    }
    Ok(trimmed.to_string())
}

/// Conversation params as accepted by `update_conversation_params`: absent, or
/// a bounded JSON object.
pub(crate) fn check_params(params: Option<&str>) -> Result<(), String> {
    let Some(raw) = params else { return Ok(()) };
    if raw.len() > MAX_MESSAGE_BYTES {
        return Err("params payload too large".into());
    }
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(v) if v.is_object() => Ok(()),
        Ok(_) => Err("params must be a JSON object".into()),
        Err(e) => Err(format!("params is not valid JSON: {e}")),
    }
}

/* ── Validators ── */
static OLLAMA_MODEL_RE: Lazy<Regex> =
    Lazy::new(|| crate::fixed::fixed_regex!(r"^[A-Za-z0-9._:@/-]+$"));
static HF_REPO_RE: Lazy<Regex> =
    Lazy::new(|| crate::fixed::fixed_regex!(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$"));

/// Default IPC error formatter. Uses `format!("{e:#}")` so anyhow's
/// `.context("...")` chain renders in full at the renderer boundary —
/// previously this was `e.to_string()` which dropped every wrapper
/// context the crate carefully attaches in rag / models / lora /
/// history. Audit H-R3 (2026-05-27): consolidate on the chain-printing
/// formatter that the LoRA + image-gen IPCs already use directly.
pub fn map_err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

// A plain `#[tauri::command] fn` runs on the main thread, and the window stands
// still until it returns. A command that reads files or folders, asks the
// Keychain or starts a program is therefore either `#[tauri::command(async)]`
// or uses `blocking` below. `settings_set` stays on the main thread so that two
// quick changes are stored in the order they were made.

/// Run a blocking closure on the blocking thread pool and flatten both the
/// join error and the closure's own error into a `String`. Collapses the
/// `spawn_blocking(...).await.map_err(...)?.map_err(...)` boilerplate that
/// ~30 commands repeated verbatim.
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> anyhow::Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(map_err)?
        .map_err(map_err)
}

pub fn validate_ollama_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 256 {
        return Err("ollama model name length out of range".into());
    }
    if name.starts_with('-') {
        return Err("ollama model name must not start with '-'".into());
    }
    if name.contains("..") {
        return Err("ollama model name must not contain '..'".into());
    }
    if !OLLAMA_MODEL_RE.is_match(name) {
        return Err("ollama model name has illegal characters".into());
    }
    Ok(())
}

pub fn validate_hf_repo(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 256 {
        return Err("HF repo id length out of range".into());
    }
    if id.starts_with('-') || id.contains("..") {
        return Err("HF repo id must not start with '-' or contain '..'".into());
    }
    let base = id;
    if !HF_REPO_RE.is_match(base) {
        return Err("HF repo id must match org/name".into());
    }
    // Each segment must contain at least one alphanumeric (rules out names like "./.")
    for seg in base.split('/') {
        if !seg.chars().any(|c| c.is_ascii_alphanumeric()) {
            return Err("HF repo id segments must contain alphanumerics".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod approval_rules_tests;

#[cfg(test)]
mod provenance_tests {
    use super::*;

    #[test]
    fn provenance_record_rules() {
        assert!(check_provenance("user", None).is_ok());
        assert!(check_provenance("assistant", None).is_ok());
        assert!(check_provenance("user", Some(r#"{"pasted":true}"#)).is_ok());
        assert!(check_provenance("assistant", Some(r#"{"pasted":true}"#)).is_err());
        // A reply's record says only whether its context held outside content.
        assert!(check_provenance("assistant", Some(r#"{"outsideContext":true}"#)).is_ok());
        assert!(check_provenance("assistant", Some("{}")).is_ok());
        assert!(check_provenance("assistant", Some(r#"{"outsideContext":"yes"}"#)).is_err());
        assert!(check_provenance(
            "assistant",
            Some(r#"{"outsideContext":true,"imported":true}"#)
        )
        .is_err());
        assert!(check_provenance("system", Some("{}")).is_err());
        assert!(check_provenance("tool", Some(r#"{"outsideContext":true}"#)).is_err());
        assert!(check_provenance("user", Some("[1,2]")).is_err());
        assert!(check_provenance("user", Some("not json")).is_err());
        let big = format!(
            r#"{{"outsideHosts":["{}"]}}"#,
            "a".repeat(MAX_MESSAGE_PROVENANCE_BYTES)
        );
        assert!(check_provenance("user", Some(&big)).is_err());
    }
}

#[cfg(test)]
mod model_name_tests {
    use super::*;

    #[test]
    fn model_names_are_bounded_and_printable() {
        for ok in [
            None,
            Some(""),
            Some("qwen2.5-coder:7b"),
            Some("mlx-community/Llama-3.2-3B-Instruct-4bit"),
            Some("/Users/u/Models/Ünïcode model/m.gguf"),
        ] {
            assert!(check_model_name(ok).is_ok(), "{ok:?}");
        }
        let long = "m".repeat(MAX_MODEL_NAME_BYTES + 1);
        for bad in [long.as_str(), "a\nb", "a\u{0}b", "a\u{1b}[0m", "a\u{85}b"] {
            assert!(check_model_name(Some(bad)).is_err(), "{bad:?}");
        }
    }
}
