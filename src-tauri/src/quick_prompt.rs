// Menu-bar quick-prompt: ephemeral, no persistence. Streams a single LLM reply
// over `quick-prompt-response:{op_id}` events and fires a final
// `quick-prompt-completed` event so the main ChatWindow can toast.
//
// Routes to whichever backend (MLX or Ollama) is currently running. Falls back
// to the persisted `last_model` / `last_backend` if none is — Ollama can answer
// for those; for MLX we say that the model has to be started. If neither path
// resolves we emit an error chunk and complete. Strict v1.3: no images, no history, no memory, no model picker.

use anyhow::{anyhow, Context, Result};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::settings;

// Maturity review P0 #3: previously every quick-prompt submit built a fresh
// `reqwest::Client` (TLS handshake + new connection pool). Hoisted to a
// process-static client — same timeout (180s) + redirect policy as before.
// One client for both MLX and Ollama backends; both are loopback so the
// connection pool is small and shared safely, and no proxy is involved.
static QUICK_HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    crate::net::loopback_client_builder()
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build quick-prompt http client")
});

/// Quick-prompt window logical size. Frameless, always-on-top, centered.
/// The height fits the prompt; it grows while a reply is shown.
pub const QUICK_WIDTH: f64 = 600.0;
pub const QUICK_HEIGHT: f64 = 120.0;
const QUICK_REPLY_HEIGHT: f64 = 420.0;

/// Stable label for the quick prompt window. Single instance; reopen reuses it.
pub const QUICK_LABEL: &str = "quick";

/// Hard cap on the accumulated reply body. A hostile or buggy local server
/// could stream unbounded bytes back; without a cap we'd grow `acc` until the
/// process is OOM-killed. 8 MiB is far larger than any reasonable single-turn
/// reply (typical replies are well under 32 KiB), but small enough that even
/// a runaway stream lands inside resident memory.
const QUICK_REPLY_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Hard cap on a single un-terminated stream line. The reply cap only counts
/// emitted deltas; a newline-less flood would grow the line buffer unbounded.
/// MED (2026-05-29).
const QUICK_LINE_BUF_MAX: usize = 1024 * 1024;

#[derive(Serialize, Clone)]
pub struct QuickPromptChunk {
    pub op_id: String,
    pub delta: String,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct QuickPromptCompleted {
    pub op_id: String,
    pub reply: String,
    pub model: Option<String>,
    pub backend: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct OllamaStreamLine {
    #[serde(default)]
    message: Option<OllamaMessage>,
    #[serde(default)]
    done: bool,
}

#[derive(Deserialize)]
struct OllamaMessage {
    #[serde(default)]
    content: String,
}

/// Outcome of feeding one network chunk into a streaming line parser.
struct StreamProgress {
    /// Content deltas extracted from complete lines in this chunk.
    deltas: Vec<String>,
    /// True once a stream-terminating line was seen (`[DONE]` / `done:true`).
    done: bool,
}

/// Parse SSE `data:` lines from the OpenAI-compatible streaming format.
/// `buf` carries the partial trailing line between calls; complete lines are
/// drained from it. Pure (no IO) so it's unit-testable on chunk boundaries.
fn parse_mlx_chunk(buf: &mut String, chunk: &str) -> StreamProgress {
    buf.push_str(chunk);
    let mut deltas = Vec::new();
    let mut done = false;
    // Single O(n) pass over complete lines + one drain (see parse_openai_chunk
    // in custom_backend.rs — the old per-line drain was O(n²)). PERF 2026-05-30.
    let Some(last_nl) = buf.rfind('\n') else {
        return StreamProgress { deltas, done };
    };
    for line in buf[..=last_nl].split('\n') {
        let line = line.trim();
        if !line.starts_with("data:") {
            continue;
        }
        let payload = line[5..].trim();
        if payload == "[DONE]" {
            done = true;
            break;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(payload) {
            if let Some(delta) = v
                .pointer("/choices/0/delta/content")
                .and_then(|x| x.as_str())
            {
                if !delta.is_empty() {
                    deltas.push(delta.to_string());
                }
            }
        }
    }
    buf.drain(..=last_nl);
    StreamProgress { deltas, done }
}

/// Parse Ollama NDJSON streaming frames. Same line-buffering contract as
/// [`parse_mlx_chunk`]: `buf` retains the partial trailing line between calls.
fn parse_ollama_chunk(buf: &mut String, chunk: &str) -> StreamProgress {
    buf.push_str(chunk);
    let mut deltas = Vec::new();
    let mut done = false;
    let Some(last_nl) = buf.rfind('\n') else {
        return StreamProgress { deltas, done };
    };
    for line in buf[..=last_nl].split('\n') {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<OllamaStreamLine>(line) {
            if let Some(msg) = parsed.message {
                if !msg.content.is_empty() {
                    deltas.push(msg.content);
                }
            }
            if parsed.done {
                done = true;
                break;
            }
        }
    }
    buf.drain(..=last_nl);
    StreamProgress { deltas, done }
}

/// Create the quick prompt window on demand. If it already exists, just
/// show + focus it. Returns the window so the caller can position/center it.
pub fn ensure_window(app: &AppHandle) -> Result<()> {
    if let Some(existing) = app.get_webview_window(QUICK_LABEL) {
        existing.show().ok();
        existing.set_focus().ok();
        return Ok(());
    }
    let win = WebviewWindowBuilder::new(
        app,
        QUICK_LABEL,
        // Dedicated lightweight entry (quick.html / main-quick.tsx) — imports
        // only <QuickPrompt>, not the chat App or the ~415 KB markdown render
        // graph. The `?quick=1` flag is retained so the legacy index.html
        // branch in main.tsx still resolves if this ever falls back to it.
        WebviewUrl::App("quick.html?quick=1".into()),
    )
    .title("Froglips Quick Prompt")
    .inner_size(QUICK_WIDTH, QUICK_HEIGHT)
    .always_on_top(true)
    .decorations(false)
    .resizable(false)
    .skip_taskbar(true)
    .focused(true)
    .center()
    .build()
    .map_err(|e| anyhow!("create quick window failed: {e}"))?;

    // Hide on blur — keep alive for fast reopen. Best-effort; if blur events
    // aren't delivered (some platforms) the user can still Esc to hide.
    let app_for_blur = app.clone();
    win.on_window_event(move |evt| {
        if let tauri::WindowEvent::Focused(false) = evt {
            if let Some(w) = app_for_blur.get_webview_window(QUICK_LABEL) {
                let _ = w.hide();
            }
        }
    });
    Ok(())
}

/// Toggle window visibility. Called from the global shortcut handler.
pub fn toggle_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(QUICK_LABEL) {
        let visible = w.is_visible().unwrap_or(false);
        if visible {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    } else {
        let _ = ensure_window(app);
    }
}

/// Size the window for a reply, or for the prompt alone. Its top edge stays.
pub fn show_reply(app: &AppHandle, shown: bool) {
    let height = if shown {
        QUICK_REPLY_HEIGHT
    } else {
        QUICK_HEIGHT
    };
    if let Some(w) = app.get_webview_window(QUICK_LABEL) {
        let top_left = w.outer_position();
        let _ = w.set_size(tauri::LogicalSize::new(QUICK_WIDTH, height));
        if let Ok(p) = top_left {
            let _ = w.set_position(p);
        }
    }
}

fn server_state(app: &AppHandle) -> Result<crate::commands::ServerHandle> {
    app.try_state::<crate::commands::ServerHandle>()
        .map(|s| s.inner().clone())
        .context("the model server is not available")
}

/// Resolve the model + backend to use: the running one, else the last one used.
/// Does not start anything.
async fn resolve_default(app: &AppHandle) -> Result<(String, String)> {
    let running = server_state(app)?.status().await;
    if let (true, Some(model), Some(backend)) = (running.running, running.model, running.backend) {
        return Ok((model, backend));
    }
    let s = settings::load();
    let (Some(backend), Some(model)) = (s.last_backend, s.last_model) else {
        return Err(anyhow!("Start a model in Froglips first."));
    };
    if backend != "mlx" && backend != "ollama" {
        return Err(anyhow!(
            "The quick prompt answers with Ollama and MLX models. Start one in Froglips first."
        ));
    }
    Ok((model, backend))
}

/// Stream a reply from the OpenAI-compatible MLX endpoint. Emits per-chunk
/// deltas on `quick-prompt-response:{op_id}`. Returns the accumulated reply.
async fn stream_mlx(
    app: AppHandle,
    op_id: String,
    model: String,
    prompt: String,
) -> Result<String> {
    let server = server_state(&app)?
        .mlx_endpoint(&model)
        .await?
        .with_context(|| format!("\"{model}\" is not running — start it first"))?;
    let url = format!("{}/v1/chat/completions", server.base_url());
    let body = serde_json::json!({
        "model": model,
        "stream": true,
        "temperature": 0.7,
        "max_tokens": 1024,
        "messages": [{ "role": "user", "content": prompt }],
    });
    // P0 #3: use the process-static client (QUICK_HTTP). Redirect-disable
    // + 180s timeout baked into the builder; rationale preserved at the
    // QUICK_HTTP definition site.
    let resp = QUICK_HTTP
        .post(&url)
        .bearer_auth(server.token())
        .json(&body)
        .send()
        .await
        .context("POST chat completions")?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = crate::net::read_text_capped(resp, crate::net::ERROR_BODY_BYTES).await;
        return Err(anyhow!("mlx server {st}: {txt}"));
    }
    let mut acc = String::new();
    let stream = resp.bytes_stream();
    use futures::StreamExt;
    let mut buf = String::new();
    let mut decoder = crate::sse_decode::Utf8StreamDecoder::default();
    tokio::pin!(stream);
    // Hoist the per-op event name once — it's invariant for the whole stream.
    // (Was re-formatted via `format!` on every per-token emit.) PERF: IPC
    // coalesce 2026-06-16.
    let event_name = format!("quick-prompt-response:{op_id}");
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.context("read chunk")?;
        let text = decoder.push(&bytes);
        let progress = parse_mlx_chunk(&mut buf, &text);
        if buf.len() > QUICK_LINE_BUF_MAX {
            return Err(anyhow!(
                "stream line exceeded {QUICK_LINE_BUF_MAX} bytes without a delimiter"
            ));
        }
        // Coalesce this network chunk's token deltas into ONE IPC event
        // instead of one event per token. ORDER is preserved (concat in
        // arrival order) and the per-reply byte cap is applied to the JOINED
        // string with the same char-boundary-safe truncation as before. PERF:
        // IPC coalesce 2026-06-16.
        if !progress.deltas.is_empty() {
            let joined: String = progress.deltas.concat();
            // Body cap: if appending this chunk would exceed the per-reply
            // ceiling, append what fits and bail out — defends against a
            // hostile local server replying with unbounded bytes.
            if acc.len() + joined.len() > QUICK_REPLY_MAX_BYTES {
                let remaining = QUICK_REPLY_MAX_BYTES.saturating_sub(acc.len());
                // Respect char boundaries so we don't push half a codepoint.
                let mut take = joined.len().min(remaining);
                while take > 0 && !joined.is_char_boundary(take) {
                    take -= 1;
                }
                let truncated = joined[..take].to_string();
                if !truncated.is_empty() {
                    acc.push_str(&truncated);
                    let _ = app.emit(
                        &event_name,
                        QuickPromptChunk {
                            op_id: op_id.clone(),
                            delta: truncated,
                            done: false,
                            error: None,
                        },
                    );
                }
                return Ok(acc);
            }
            acc.push_str(&joined);
            let _ = app.emit(
                &event_name,
                QuickPromptChunk {
                    op_id: op_id.clone(),
                    delta: joined,
                    done: false,
                    error: None,
                },
            );
        }
        if progress.done {
            return Ok(acc);
        }
    }
    Ok(acc)
}

/// Stream from Ollama's `/api/chat`. Uses its native NDJSON stream rather
/// than the OpenAI-compat path so we don't depend on Ollama's compat-mode flags.
async fn stream_ollama(
    app: AppHandle,
    op_id: String,
    model: String,
    prompt: String,
) -> Result<String> {
    // An Ollama Cloud model is answered by ollama.com through the service,
    // which may not use the proxy. Nobody can be asked from here.
    crate::backend_process::check_ollama_cloud_route(&model).await?;
    let url = format!(
        "http://{}:{}/api/chat",
        crate::backend_process::OLLAMA_HOST,
        crate::backend_process::OLLAMA_PORT
    );
    let body = serde_json::json!({
        "model": model,
        "stream": true,
        "messages": [{ "role": "user", "content": prompt }],
    });
    // P0 #3: use the process-static client (QUICK_HTTP). Same redirect /
    // timeout settings as the MLX path; see QUICK_HTTP definition.
    let resp = QUICK_HTTP
        .post(&url)
        .json(&body)
        .send()
        .await
        .context("POST ollama chat")?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = crate::net::read_text_capped(resp, crate::net::ERROR_BODY_BYTES).await;
        return Err(anyhow!("ollama {st}: {txt}"));
    }
    // NDJSON: pull bytes, split on '\n', JSON-decode each non-empty frame.
    let mut acc = String::new();
    let stream = resp.bytes_stream();
    use futures::StreamExt;
    let mut buf = String::new();
    let mut decoder = crate::sse_decode::Utf8StreamDecoder::default();
    tokio::pin!(stream);
    // Hoist the per-op event name once (see stream_mlx). PERF: IPC coalesce.
    let event_name = format!("quick-prompt-response:{op_id}");
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.context("read ollama chunk")?;
        let text = decoder.push(&bytes);
        let progress = parse_ollama_chunk(&mut buf, &text);
        if buf.len() > QUICK_LINE_BUF_MAX {
            return Err(anyhow!(
                "stream line exceeded {QUICK_LINE_BUF_MAX} bytes without a delimiter"
            ));
        }
        // Coalesce this chunk's deltas into one IPC event — order-preserving,
        // cap applied to the joined string. Same shape as the MLX path. PERF:
        // IPC coalesce 2026-06-16.
        if !progress.deltas.is_empty() {
            let joined: String = progress.deltas.concat();
            // Same body cap as the MLX path — bail at QUICK_REPLY_MAX_BYTES.
            if acc.len() + joined.len() > QUICK_REPLY_MAX_BYTES {
                let remaining = QUICK_REPLY_MAX_BYTES.saturating_sub(acc.len());
                let mut take = joined.len().min(remaining);
                while take > 0 && !joined.is_char_boundary(take) {
                    take -= 1;
                }
                let truncated = joined[..take].to_string();
                if !truncated.is_empty() {
                    acc.push_str(&truncated);
                    let _ = app.emit(
                        &event_name,
                        QuickPromptChunk {
                            op_id: op_id.clone(),
                            delta: truncated,
                            done: false,
                            error: None,
                        },
                    );
                }
                return Ok(acc);
            }
            acc.push_str(&joined);
            let _ = app.emit(
                &event_name,
                QuickPromptChunk {
                    op_id: op_id.clone(),
                    delta: joined,
                    done: false,
                    error: None,
                },
            );
        }
        if progress.done {
            return Ok(acc);
        }
    }
    Ok(acc)
}

/// Run a quick prompt end-to-end. Spawns onto the tokio runtime; on completion
/// emits `quick-prompt-completed` to the main window. Errors are surfaced
/// inside the completion event rather than propagated as a Tauri command error,
/// so the quick window UI always settles into a final state.
pub async fn run(app: AppHandle, op_id: String, text: String) -> Result<(), String> {
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        return Err("prompt empty".into());
    }
    if trimmed.len() > 8 * 1024 {
        return Err("prompt too long (max 8 KiB)".into());
    }

    let (model, backend) = match resolve_default(&app).await {
        Ok(t) => t,
        Err(e) => {
            let _ = app.emit(
                &format!("quick-prompt-response:{op_id}"),
                QuickPromptChunk {
                    op_id: op_id.clone(),
                    delta: String::new(),
                    done: true,
                    error: Some(e.to_string()),
                },
            );
            let _ = app.emit(
                "quick-prompt-completed",
                QuickPromptCompleted {
                    op_id,
                    reply: String::new(),
                    model: None,
                    backend: None,
                    error: Some(e.to_string()),
                },
            );
            return Ok(());
        }
    };

    let result = if backend == "ollama" {
        stream_ollama(app.clone(), op_id.clone(), model.clone(), trimmed).await
    } else {
        stream_mlx(app.clone(), op_id.clone(), model.clone(), trimmed).await
    };

    match result {
        Ok(reply) => {
            let _ = app.emit(
                &format!("quick-prompt-response:{op_id}"),
                QuickPromptChunk {
                    op_id: op_id.clone(),
                    delta: String::new(),
                    done: true,
                    error: None,
                },
            );
            let _ = app.emit(
                "quick-prompt-completed",
                QuickPromptCompleted {
                    op_id,
                    reply,
                    model: Some(model),
                    backend: Some(backend),
                    error: None,
                },
            );
        }
        Err(e) => {
            let msg = e.to_string();
            let _ = app.emit(
                &format!("quick-prompt-response:{op_id}"),
                QuickPromptChunk {
                    op_id: op_id.clone(),
                    delta: String::new(),
                    done: true,
                    error: Some(msg.clone()),
                },
            );
            let _ = app.emit(
                "quick-prompt-completed",
                QuickPromptCompleted {
                    op_id,
                    reply: String::new(),
                    model: Some(model),
                    backend: Some(backend),
                    error: Some(msg),
                },
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect_mlx(chunks: &[&str]) -> (String, bool) {
        let mut buf = String::new();
        let mut acc = String::new();
        let mut done = false;
        for c in chunks {
            let p = parse_mlx_chunk(&mut buf, c);
            for d in p.deltas {
                acc.push_str(&d);
            }
            if p.done {
                done = true;
                break;
            }
        }
        (acc, done)
    }

    fn collect_ollama(chunks: &[&str]) -> (String, bool) {
        let mut buf = String::new();
        let mut acc = String::new();
        let mut done = false;
        for c in chunks {
            let p = parse_ollama_chunk(&mut buf, c);
            for d in p.deltas {
                acc.push_str(&d);
            }
            if p.done {
                done = true;
                break;
            }
        }
        (acc, done)
    }

    fn mlx_line(content: &str) -> String {
        format!(
            "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n",
            serde_json::Value::String(content.into())
        )
    }

    #[test]
    fn mlx_parses_single_complete_line() {
        let (acc, done) = collect_mlx(&[&mlx_line("hello")]);
        assert_eq!(acc, "hello");
        assert!(!done);
    }

    #[test]
    fn mlx_handles_line_split_across_chunks() {
        let full = mlx_line("split me");
        let (a, b) = full.split_at(full.len() / 2);
        let (acc, _) = collect_mlx(&[a, b]);
        assert_eq!(acc, "split me");
    }

    #[test]
    fn mlx_handles_multiple_lines_per_chunk() {
        let blob = format!("{}{}", mlx_line("foo"), mlx_line("bar"));
        let (acc, _) = collect_mlx(&[&blob]);
        assert_eq!(acc, "foobar");
    }

    #[test]
    fn mlx_done_marker_terminates() {
        let chunk = format!("{}data: [DONE]\n", mlx_line("x"));
        let (acc, done) = collect_mlx(&[&chunk]);
        assert_eq!(acc, "x");
        assert!(done);
    }

    #[test]
    fn mlx_ignores_non_data_lines() {
        let (acc, _) = collect_mlx(&[": keep-alive comment\n", &mlx_line("ok")]);
        assert_eq!(acc, "ok");
    }

    #[test]
    fn ollama_parses_and_terminates_on_done() {
        let chunks = [
            "{\"message\":{\"content\":\"hel\"},\"done\":false}\n",
            "{\"message\":{\"content\":\"lo\"},\"done\":false}\n",
            "{\"message\":{\"content\":\"\"},\"done\":true}\n",
        ];
        let (acc, done) = collect_ollama(&chunks);
        assert_eq!(acc, "hello");
        assert!(done);
    }

    #[test]
    fn ollama_handles_frame_split_mid_line() {
        let line = "{\"message\":{\"content\":\"abc\"},\"done\":false}\n";
        let (a, b) = line.split_at(10);
        let (acc, _) = collect_ollama(&[a, b]);
        assert_eq!(acc, "abc");
    }

    #[test]
    fn ollama_skips_blank_lines() {
        let (acc, _) = collect_ollama(&["\n\n{\"message\":{\"content\":\"z\"},\"done\":false}\n"]);
        assert_eq!(acc, "z");
    }
}
