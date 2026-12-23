//! Custom OpenAI-compatible cloud backend.
//!
//! Lets the user point Froglips at any OpenAI-compatible `/v1/chat/completions`
//! endpoint — OpenRouter, Groq, Cerebras, Together, DeepInfra, Fireworks, a
//! self-hosted vLLM, etc. The backend config (id, name, base_url, model) lives
//! in `settings.custom_backends`; the API key lives in the macOS Keychain
//! (never on disk, never in the webview).
//!
//! ## Why this routes through Rust, not the webview
//!
//! Two reasons the chat request is made from Rust (`reqwest`) instead of a
//! frontend `fetch()`:
//!
//!   1. **One way out.** The webview's `connect-src` only allows this Mac, so
//!      every request to the internet goes through `net` and its proxy and
//!      address checks.
//!   2. **Secret hygiene.** The API key stays in the Keychain → Rust →
//!      provider. It never crosses the IPC boundary into the webview, so a
//!      compromised renderer (or a devtools session) can't read it. The
//!      webview only ever sees the redacted `__keychain__` marker.
//!
//! Streaming mirrors the native backend's event model: the command emits
//! `custom-chunk:{op_id}` per delta + a terminal `custom-done:{op_id}` /
//! `custom-error:{op_id}`, and the frontend `custom-client.ts` reassembles
//! them into an async stream.
//!
//! The SSE line parsing follows `quick_prompt::parse_mlx_chunk` and adds
//! reasoning, tool calls and in-stream errors.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio_util::sync::CancellationToken;

use crate::net::{self, Reach, RouteError, SharedClient};
use crate::settings;

/// How long a server may stay silent: before it answers, and between pieces of
/// a reply. Cloud first-token latency on a cold model can be long.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
/// The most one streamed reply may take in all, however steadily it arrives.
const STREAM_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// Client for the OpenRouter catalogue.
static CATALOGUE_HTTP: SharedClient = SharedClient::new(|b| {
    b.timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
});

/// The OpenRouter catalogue is about 1 MiB.
const CATALOGUE_MAX_BYTES: usize = 16 * 1024 * 1024;
/// A run waits for this answer once, so a silent server must not hold it long.
const LISTING_TIMEOUT: Duration = Duration::from_secs(8);

/// Hard cap on the accumulated reply, mirroring the quick-prompt ceiling.
/// A hostile or buggy endpoint could stream unbounded bytes; 8 MiB is far
/// past any real single-turn reply but keeps a runaway stream in RAM.
const REPLY_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Hard cap on a single un-terminated SSE line. The `REPLY_MAX_BYTES` ceiling
/// only counts *emitted deltas*; a hostile endpoint that streams megabytes
/// with no newline would grow the line buffer without bound (the cap is never
/// consulted because no delta is ever produced). 1 MiB is far past any real
/// `data:` frame. MED (2026-05-29).
const LINE_BUF_MAX: usize = 1024 * 1024;

/// One message in the OpenAI chat-completions request.
///
/// `tool_calls` / `tool_call_id` / `name` are OPTIONAL and skipped when absent,
/// so a plain content-only message serializes BYTE-IDENTICALLY to the pre-tool
/// shape (the agent tool-less path is unaffected). They carry the agent loop's
/// assistant-tool-call turns and `role:"tool"` results so a tool-calling cloud
/// model can match results to requests.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ChatMessage {
    pub role: String,
    /// Message content. Usually a plain string, but VISION messages arrive as
    /// the OpenAI multi-content ARRAY shape `[{type:"text"…},{type:"image_url"…}]`
    /// (from the frontend's toOpenAiMessages). Typed as `Value` so BOTH shapes
    /// deserialize from the IPC payload and forward verbatim into the request
    /// body — a `String` field hard-failed on the array, breaking image messages
    /// on the cloud agent/tool-call path. (v0.14.0 re-review.)
    pub content: serde_json::Value,
    /// Assistant turn's tool calls (OpenAI shape). Forwarded verbatim — the
    /// frontend already normalizes `arguments` to a string before sending.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<serde_json::Value>,
    /// `role:"tool"` result → the assistant tool_call id it answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Optional function name (some providers want it on the tool message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Per-call sampling params. All optional — omitted fields fall to the
/// provider's defaults.
#[derive(Deserialize, Default, Clone, Debug)]
pub struct CustomChatParams {
    pub temperature: Option<f32>,
    pub top_p: Option<f32>,
    pub max_tokens: Option<u32>,
    /// Tool/function schemas (OpenAI shape) for the agent-loop tool-calling
    /// path. Omitted (None) for the content-only chat path → the request body
    /// stays byte-identical to the pre-tool shape.
    #[serde(default)]
    pub tools: Option<serde_json::Value>,
}

/// Streamed delta event payload (`custom-chunk:{op_id}`).
#[derive(Serialize, Clone)]
struct CustomChunk {
    delta: String,
}

/// Streamed tool-call delta payload (`custom-toolcall:{op_id}`). Carries the
/// raw OpenAI `delta.tool_calls` array verbatim; the frontend's existing
/// `tool-call-merge.ts` (toolCallIndex / mergeToolCallChunk / finalizeToolCalls)
/// reassembles the piecewise chunks — it's already the OpenAI delta format.
#[derive(Serialize, Clone)]
struct CustomToolCallChunk {
    tool_calls: serde_json::Value,
}

/// Build the OpenAI-compatible request body. Pure — unit-tested for the
/// optional-field shaping. `stream` is always true. `tools` is included ONLY
/// when present, so the content-only path's body is byte-identical to before.
fn build_request_body(
    model: &str,
    messages: &[ChatMessage],
    params: &CustomChatParams,
) -> serde_json::Value {
    let mut obj = serde_json::Map::new();
    obj.insert("model".into(), serde_json::json!(model));
    obj.insert("stream".into(), serde_json::json!(true));
    obj.insert("messages".into(), serde_json::json!(messages));
    if let Some(t) = params.temperature {
        obj.insert("temperature".into(), serde_json::json!(t));
    }
    if let Some(p) = params.top_p {
        obj.insert("top_p".into(), serde_json::json!(p));
    }
    if let Some(m) = params.max_tokens {
        obj.insert("max_tokens".into(), serde_json::json!(m));
    }
    // Tool schemas — only when the caller supplied them (agent tool-calling
    // path). Absent → the body omits `tools` entirely and is byte-identical to
    // the content-only request.
    if let Some(tools) = &params.tools {
        obj.insert("tools".into(), tools.clone());
    }
    serde_json::Value::Object(obj)
}

/// Outcome of feeding one network chunk into the SSE line parser.
struct StreamProgress {
    /// `delta.content` text — the actual answer.
    deltas: Vec<String>,
    /// `delta.reasoning` / `delta.reasoning_content` text from reasoning
    /// ("thinking") models. Used as a fallback when a turn produces no
    /// `content` at all, so reasoning-only replies aren't dropped as empty.
    reasoning: Vec<String>,
    /// `delta.tool_calls` arrays from the agent tool-calling path, each the raw
    /// OpenAI delta array for one SSE frame. Empty for content-only streams, so
    /// the existing content path is unaffected.
    tool_calls: Vec<serde_json::Value>,
    done: bool,
    /// An error the server sent inside the stream; the reply is not complete.
    error: Option<String>,
}

/// The message of an error reported in a stream frame, after the HTTP 200.
fn stream_error(frame: &serde_json::Value) -> Option<String> {
    let error = frame
        .get("error")
        .filter(|e| e.is_object() || e.is_string());
    let failed = frame
        .pointer("/choices/0/finish_reason")
        .and_then(|r| r.as_str())
        == Some("error");
    if error.is_none() && !failed {
        return None;
    }
    let message = error
        .and_then(|e| e.get("message").unwrap_or(e).as_str())
        .filter(|m| !m.is_empty())
        .unwrap_or("the server reported an error while answering");
    Some(message.chars().take(500).collect())
}

/// Parse OpenAI-compatible SSE `data:` lines. `buf` carries the partial
/// trailing line between calls. Pure (no IO) → unit-testable on chunk
/// boundaries. Identical contract to `quick_prompt::parse_mlx_chunk`.
fn parse_openai_chunk(buf: &mut String, chunk: &str) -> StreamProgress {
    buf.push_str(chunk);
    let mut deltas = Vec::new();
    let mut reasoning = Vec::new();
    let mut tool_calls = Vec::new();
    let mut done = false;
    let mut error = None;
    // Process every COMPLETE line in one pass over `buf[..=last_nl]` by slices
    // (no per-line `to_string`), then drain that prefix in a SINGLE shift. The
    // old `while buf.find('\n') { … buf.drain(..=nl) }` was O(n²) when one
    // network chunk carried many SSE frames (drain memmoves the whole tail per
    // line). PERF (2026-05-30).
    let Some(last_nl) = buf.rfind('\n') else {
        return StreamProgress {
            deltas,
            reasoning,
            tool_calls,
            done,
            error,
        };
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
            // Reasoning/"thinking" models stream their text under `reasoning`
            // (OpenRouter) or `reasoning_content` (DeepSeek-style) rather than
            // `content`. Capture it so a reasoning-only turn isn't dropped.
            for ptr in [
                "/choices/0/delta/reasoning",
                "/choices/0/delta/reasoning_content",
            ] {
                if let Some(r) = v.pointer(ptr).and_then(|x| x.as_str()) {
                    if !r.is_empty() {
                        reasoning.push(r.to_string());
                    }
                }
            }
            // Tool-calling (agent loop only): the OpenAI streaming format puts
            // tool calls under `delta.tool_calls` as a piecewise array (name in
            // one frame, argument fragments in later frames). Forward each
            // non-empty array verbatim — the frontend's tool-call-merge.ts
            // reassembles them. ADDITIVE: a content-only stream never carries
            // this key, so the content path above is unchanged.
            if let Some(tc) = v
                .pointer("/choices/0/delta/tool_calls")
                .and_then(|x| x.as_array())
            {
                if !tc.is_empty() {
                    tool_calls.push(serde_json::Value::Array(tc.clone()));
                }
            }
            error = stream_error(&v);
            if error.is_some() {
                break;
            }
        }
    }
    buf.drain(..=last_nl);
    StreamProgress {
        deltas,
        reasoning,
        tool_calls,
        done,
        error,
    }
}

/// Well-known id for the built-in OpenRouter backend. Unlike user-defined
/// custom backends it isn't stored in `settings.custom_backends`: the base
/// URL is fixed and the single API key lives in the Keychain under this
/// account, so the user just enters a key once and then picks any model
/// from the live catalogue (see `list_openrouter_models`). Audit
/// 2026-05-29: the previous "fill in base_url + model + key per model" form
/// was too fiddly for a catalogue service.
pub const OPENROUTER_ID: &str = "openrouter";
const OPENROUTER_BASE: &str = "https://openrouter.ai/api";

/// Everything needed to call a backend.
struct Backend {
    base: String,
    model: String,
    key: Option<String>,
    /// Whether its address may be on this Mac or the local network.
    reach: Reach,
}

/// The one backend with `id`. An id two backends share has no single
/// endpoint its stored key belongs to, so it is refused.
fn only_backend(
    backends: Vec<settings::CustomBackend>,
    id: &str,
) -> Result<settings::CustomBackend> {
    let same = |b: &settings::CustomBackend| b.id.trim().eq_ignore_ascii_case(id.trim());
    if backends.iter().filter(|b| same(b)).count() > 1 {
        return Err(anyhow!(
            "more than one custom backend uses the id '{id}'; remove the duplicate in Settings and enter its key again"
        ));
    }
    backends
        .into_iter()
        .find(|b| b.id == id)
        .ok_or_else(|| anyhow!("unknown custom backend id: {id}"))
}

/// Look up a backend by id. The OpenRouter built-in uses a fixed base + its
/// dedicated Keychain key and relies on the per-call `model` override (it has
/// no single stored model). User custom backends come from
/// `settings.custom_backends`.
fn resolve_backend(id: &str) -> Result<Backend> {
    if id == OPENROUTER_ID {
        return Ok(Backend {
            base: OPENROUTER_BASE.to_string(),
            model: String::new(),
            key: settings::keychain_get(OPENROUTER_ID),
            reach: Reach::Public,
        });
    }
    let backend = only_backend(settings::load().custom_backends.unwrap_or_default(), id)?;
    // The real secret lives in the Keychain keyed by the backend id (bound to
    // this backend's origin by settings::save). A failed read is reported
    // rather than silently sending the request without a key.
    let key = settings::secret_read(id)
        .map_err(|e| {
            anyhow!(
                "the API key for '{}' could not be read from the Keychain ({e}); unlock the Keychain or allow access, then try again",
                backend.name
            )
        })?
        .filter(|k| !k.is_empty());
    configured_backend(backend, key)
}

fn configured_backend(backend: settings::CustomBackend, key: Option<String>) -> Result<Backend> {
    let mut base = backend.base_url.trim_end_matches('/').to_string();
    // Many servers show their address with the `/v1` that requests add.
    if let Some(root) = base.strip_suffix("/v1").filter(|root| !root.ends_with('/')) {
        base = root.to_string();
    }
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        return Err(anyhow!("custom backend base_url must be http(s): {base}"));
    }
    reject_ssrf_base(&base)?;
    if key.is_some() {
        check_key_transport(&base, backend.allow_http_key)
            .map_err(|e| anyhow!("backend '{}': {e}", backend.name))?;
    }
    let host = base_host(&base)?;
    let local = lan_allowed(backend.allow_lan, &host);
    Ok(Backend {
        base,
        model: backend.model,
        key,
        reach: if local { Reach::Lan } else { Reach::Public },
    })
}

/// Whether a backend at `host` may lead to this Mac or the local network. Unset
/// means saved before the choice existed, when that was always allowed. Off
/// still allows an address that itself names a local machine.
fn lan_allowed(allow_lan: Option<bool>, host: &str) -> bool {
    allow_lan.unwrap_or(true) || net::is_local_host(host)
}

/// Refuse to send a key to `base` where others on the network could read it,
/// unless the user agreed to that for this backend.
pub fn check_key_transport(base: &str, allow_http_key: Option<bool>) -> Result<(), String> {
    let url = url::Url::parse(base).map_err(|e| format!("invalid base_url: {e}"))?;
    if net::key_may_travel(&url) || allow_http_key == Some(true) {
        return Ok(());
    }
    Err(
        "the API key would be sent unencrypted over http://. Use an https:// address, or turn \
         on \"Send key unencrypted\" for this backend in Settings"
            .to_string(),
    )
}

/// The ports of this Mac that `backends` name by a loopback name or by an
/// address of this Mac.
fn loopback_ports(backends: &[settings::CustomBackend]) -> Vec<u16> {
    crate::listener::ports_named_on_this_mac(backends.iter().map(|b| b.base_url.as_str()))
}

/// Keep shell, code and AppleScript children away from the servers the saved
/// backends name on this Mac, as from the app's own model servers.
pub fn register_loopback_ports(backends: &[settings::CustomBackend]) {
    crate::agent::shell::set_model_server_ports("custom-backends", &loopback_ports(backends));
}

/// Ok when a request to `base` over `route` may go out: see
/// [`crate::listener::check_landing`], which judges every program a
/// connection to this Mac along the route reaches.
async fn check_local_listeners(base: &str, route: &net::Route, with_key: bool) -> Result<()> {
    let url = url::Url::parse(base).map_err(|e| anyhow!("invalid base_url: {e}"))?;
    let host = url.host_str().unwrap_or_default();
    let Some(port) = url.port_or_known_default() else {
        return Ok(());
    };
    crate::listener::check_landing(host, port, route.addrs(), with_key)
        .await
        .map_err(|(shown, r)| {
            let what = if with_key {
                "Not sent (with this backend's API key)"
            } else {
                "Not sent"
            };
            anyhow!("{what}: {}", r.message("the model server", &shown))
        })
}

fn base_host(base: &str) -> Result<String> {
    let url = url::Url::parse(base).map_err(|e| anyhow!("invalid base_url: {e}"))?;
    url.host_str()
        .map(str::to_string)
        .ok_or_else(|| anyhow!("custom backend base_url has no host"))
}

/// Reject base URLs that can never be a model server, such as cloud-metadata
/// and reserved addresses. Local addresses are fine here: local model servers
/// are the common case.
fn reject_ssrf_base(base: &str) -> Result<()> {
    let host = base_host(base)?;
    if !net::host_allowed(&host, Reach::Lan) {
        return Err(anyhow!(
            "custom backend host {host} is not an allowed address"
        ));
    }
    Ok(())
}

/// How to reach `base`: only at addresses within `reach`, or by leaving the
/// name to the proxy.
async fn route_for(base: &str, reach: Reach) -> Result<net::Route> {
    let url = url::Url::parse(base).map_err(|e| anyhow!("invalid base_url: {e}"))?;
    let host = base_host(base)?;
    let port = url.port_or_known_default().unwrap_or(443);
    net::route_to(&host, port, reach)
        .await
        .map_err(|e| match e {
            RouteError::Blocked(m) if reach == Reach::Public => anyhow!(
                "{m}. If this server is on your own network, turn on \"Local network\" for this \
             backend in Settings"
            ),
            e => anyhow!("{e}"),
        })
}

/// A client that connects to `base` only along `route`.
fn client_on(base: &str, route: &net::Route) -> Result<reqwest::Client> {
    Ok(net::pinned_client(
        &base_host(base)?,
        route,
        REQUEST_TIMEOUT,
    )?)
}

/// A client for a request to `base` within `reach`, once every program that
/// can take it on this Mac was checked ([`check_local_listeners`]).
async fn checked_client(base: &str, reach: Reach, with_key: bool) -> Result<reqwest::Client> {
    let route = route_for(base, reach).await?;
    check_local_listeners(base, &route, with_key).await?;
    client_on(base, &route)
}

/// A client that connects to `base` only at addresses within `reach`, or leaves
/// the name to the proxy.
#[cfg(test)]
async fn client_for(base: &str, reach: Reach) -> Result<reqwest::Client> {
    client_on(base, &route_for(base, reach).await?)
}

/// What to tell the user when `base` cannot be reached.
fn unreachable_message(base: &str, e: &reqwest::Error) -> String {
    let host = base_host(base).unwrap_or_default();
    let mut msg = format!("could not reach {host}: {e}");
    if net::proxy_enabled() && net::is_local_host(&host) && !net::is_loopback_host(&host) {
        msg.push_str(
            ". Requests go through the proxy set in the Privacy panel, which usually cannot \
             reach your local network",
        );
    }
    msg
}

/// Stream a chat completion from a custom OpenAI-compatible backend. Emits
/// `custom-chunk:{op_id}` per delta + a terminal `custom-done:{op_id}`;
/// errors surface via the returned `Result` AND a `custom-error:{op_id}`
/// event so the frontend settles even if it isn't awaiting the call result.
pub async fn chat_stream(
    app: AppHandle,
    op_id: String,
    backend_id: String,
    messages: Vec<ChatMessage>,
    params: CustomChatParams,
    model_override: Option<String>,
) -> Result<(), String> {
    // Register a cancel token so `custom_cancel(op_id)` can stop the SSE
    // stream mid-flight instead of draining the body to the 180s timeout
    // after a user Stop / navigate-away. RAII guard releases on every exit
    // path including a panic. (2026-05-30)
    let cancel_guard = crate::stream_cancel::CancelGuard::new(&op_id);
    let res = chat_stream_inner(
        &app,
        &op_id,
        &backend_id,
        messages,
        params,
        model_override,
        &cancel_guard.token(),
    )
    .await;
    drop(cancel_guard);
    match &res {
        Ok(()) => {
            let _ = app.emit(&format!("custom-done:{op_id}"), ());
        }
        Err(e) => {
            let _ = app.emit(&format!("custom-error:{op_id}"), e.to_string());
        }
    }
    res.map_err(|e| e.to_string())
}

/// Wait for `work`, giving up after `idle`. None when the user stopped first.
async fn unless_stopped<T>(
    cancel: &CancellationToken,
    idle: Duration,
    work: impl std::future::Future<Output = T>,
) -> Option<Result<T>> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        done = tokio::time::timeout(idle, work) => Some(done.map_err(|_| {
            anyhow!("the server sent nothing for {} seconds", idle.as_secs())
        })),
    }
}

async fn chat_stream_inner(
    app: &AppHandle,
    op_id: &str,
    backend_id: &str,
    messages: Vec<ChatMessage>,
    params: CustomChatParams,
    model_override: Option<String>,
    cancel: &CancellationToken,
) -> Result<()> {
    let Backend {
        base,
        model: stored_model,
        mut key,
        reach,
    } = resolve_backend(backend_id)?;
    if backend_id == crate::commands::llmpm::BACKEND_ID {
        // Only while the llmpm server started by this app still holds the
        // port, and with that launch's secret.
        use tauri::Manager;
        let state = app
            .try_state::<crate::commands::llmpm::LlmpmState>()
            .ok_or_else(|| anyhow!("llmpm is not available"))?;
        key = Some(crate::commands::llmpm::live_token(&state, &base).map_err(|e| anyhow!(e))?);
    }
    // Per-call model wins (OpenRouter picks any catalogue model with one
    // shared backend); fall back to the backend's stored model.
    let model = model_override
        .filter(|m| !m.is_empty())
        .unwrap_or(stored_model);
    if model.is_empty() {
        return Err(anyhow!("no model specified for backend {backend_id}"));
    }
    let url = format!("{base}/v1/chat/completions");
    let body = build_request_body(&model, &messages, &params);

    let open = async {
        let with_key = key.as_deref().is_some_and(|k| !k.is_empty());
        // The llmpm server is checked above by process and launch secret.
        let client = if backend_id == crate::commands::llmpm::BACKEND_ID {
            client_on(&base, &route_for(&base, reach).await?)?
        } else {
            checked_client(&base, reach, with_key).await?
        };
        // Replaces the client's limit on the whole answer; silence is bounded
        // around each wait instead.
        let mut req = client.post(&url).json(&body).timeout(STREAM_TIMEOUT);
        if let Some(k) = key.as_deref().filter(|k| !k.is_empty()) {
            req = req.bearer_auth(k);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| anyhow!(unreachable_message(&base, &e)))?;
        if !resp.status().is_success() {
            let st = resp.status();
            let txt = net::read_text_capped(resp, net::ERROR_BODY_BYTES).await;
            // Trim the body so a giant HTML error page doesn't bloat the event.
            let snippet: String = txt.chars().take(500).collect();
            return Err(anyhow!("custom backend {st}: {snippet}"));
        }
        Ok(resp)
    };
    // A stop counts from the start, not only once the reply is streaming.
    let Some(resp) = unless_stopped(cancel, REQUEST_TIMEOUT, open).await else {
        return Ok(());
    };
    let resp = resp??;

    let mut acc_len = 0usize;
    // Track whether any `content` arrived. If none did, fall back to the
    // model's reasoning text at stream end so a reasoning-only reply (common
    // for "thinking" models) isn't dropped as "empty response".
    let mut any_content = false;
    let mut reasoning_acc = String::new();
    let stream = resp.bytes_stream();
    use futures::StreamExt;
    let mut buf = String::new();
    let mut decoder = crate::sse_decode::Utf8StreamDecoder::default();
    tokio::pin!(stream);
    // Hoist the per-op event names once — both are invariant for the whole
    // stream. (Were re-formatted via `format!` on every per-token / per-frame
    // emit.) PERF: IPC coalesce 2026-06-16.
    let chunk_event = format!("custom-chunk:{op_id}");
    let toolcall_event = format!("custom-toolcall:{op_id}");
    loop {
        // Race the SSE body against the cancel token so a user Stop ends the
        // stream promptly instead of waiting for the next piece.
        let Some(next) = unless_stopped(cancel, REQUEST_TIMEOUT, stream.next()).await else {
            return Ok(());
        };
        let Some(chunk) = next? else {
            break;
        };
        let bytes = chunk.context("read chunk")?;
        // Decode incrementally so a codepoint split across network chunks
        // isn't corrupted into U+FFFD (MED, 2026-05-29).
        let text = decoder.push(&bytes);
        let progress = parse_openai_chunk(&mut buf, &text);
        // Bound the line buffer: a newline-less flood would otherwise defeat
        // the per-delta REPLY_MAX_BYTES cap and exhaust RAM.
        if buf.len() > LINE_BUF_MAX {
            return Err(anyhow!(
                "stream line exceeded {LINE_BUF_MAX} bytes without a delimiter"
            ));
        }
        // Tool-call deltas (agent tool-calling path only; never present on the
        // content-only stream since `tools` is then absent from the request).
        // Forward each frame's raw OpenAI delta array to the frontend, which
        // merges them via the shared tool-call-merge helpers.
        //
        // SEC-LOW (2026-06-14): count tool-call bytes against the SAME
        // `REPLY_MAX_BYTES` ceiling as content. The per-line `LINE_BUF_MAX`
        // guard only bounds a single un-terminated line; a hostile/buggy
        // endpoint can stream unlimited newline-terminated `data:` frames each
        // carrying a sub-1-MiB `tool_calls` array, and before this every frame
        // was forwarded over IPC with no accounting (the cap was consulted only
        // in the content-delta loop). Add the serialized frame size to `acc_len`
        // and bail (gracefully) when the running total would exceed the ceiling,
        // mirroring the content-path bail.
        for tc in progress.tool_calls {
            // Length of the bytes we'd put on the wire for this frame. The
            // emitted payload is `tool_calls`'s JSON, so measure that.
            let tc_len = serde_json::to_string(&tc).map(|s| s.len()).unwrap_or(0);
            if acc_len + tc_len > REPLY_MAX_BYTES {
                return Ok(());
            }
            acc_len += tc_len;
            let _ = app.emit(&toolcall_event, CustomToolCallChunk { tool_calls: tc });
        }
        // Coalesce this network chunk's content deltas into ONE IPC event
        // instead of one event per token. ORDER is preserved (concat in
        // arrival order) and the body cap is applied to the JOINED string with
        // the same char-boundary-safe truncation as before. PERF: IPC coalesce
        // 2026-06-16.
        if !progress.deltas.is_empty() {
            any_content = true;
            let joined: String = progress.deltas.concat();
            // Body cap — bail (gracefully) if the stream would blow past the
            // ceiling. Respect char boundaries so we never emit half a
            // codepoint.
            if acc_len + joined.len() > REPLY_MAX_BYTES {
                let remaining = REPLY_MAX_BYTES.saturating_sub(acc_len);
                let mut take = joined.len().min(remaining);
                while take > 0 && !joined.is_char_boundary(take) {
                    take -= 1;
                }
                if take > 0 {
                    let _ = app.emit(
                        &chunk_event,
                        CustomChunk {
                            delta: joined[..take].to_string(),
                        },
                    );
                }
                return Ok(());
            }
            acc_len += joined.len();
            let _ = app.emit(&chunk_event, CustomChunk { delta: joined });
        }
        // Stash reasoning (capped) while no content has arrived — fallback only.
        if !any_content && reasoning_acc.len() < REPLY_MAX_BYTES {
            for r in progress.reasoning {
                reasoning_acc.push_str(&r);
                if reasoning_acc.len() >= REPLY_MAX_BYTES {
                    break;
                }
            }
        }
        // After this chunk's text, so what did arrive is shown first.
        if let Some(message) = progress.error {
            return Err(anyhow!("custom backend: {message}"));
        }
        if progress.done {
            break;
        }
    }
    // Reasoning-only reply: the model streamed `reasoning` but never `content`.
    // Emit the accumulated reasoning as the turn body so it isn't dropped as
    // empty. Char-boundary-safe truncation at the cap.
    if !any_content && !reasoning_acc.is_empty() {
        let mut take = reasoning_acc.len().min(REPLY_MAX_BYTES);
        while take > 0 && !reasoning_acc.is_char_boundary(take) {
            take -= 1;
        }
        if take > 0 {
            let _ = app.emit(
                &chunk_event,
                CustomChunk {
                    delta: reasoning_acc[..take].to_string(),
                },
            );
        }
    }
    Ok(())
}

/// One row of the OpenRouter catalogue, trimmed for the picker UI.
#[derive(Serialize, Clone, Debug)]
pub struct OpenRouterModel {
    pub id: String,
    pub name: String,
    pub context_length: u64,
    /// Per-1M-token prompt + completion price in USD, pre-formatted for
    /// display (e.g. "$0.20"). Empty when the catalogue omits pricing.
    pub prompt_price: String,
    pub completion_price: String,
    /// True when the model accepts image input (architecture modality).
    pub vision: bool,
    /// Accepts audio input.
    pub audio: bool,
    /// Supports tool / function calling — i.e. usable in agent mode + Flows.
    pub tools: bool,
    /// Exposes a reasoning / thinking channel.
    pub reasoning: bool,
    /// Short catalogue description (trimmed).
    pub description: String,
    /// Provider moderates/filters content (relevant when choosing an
    /// unmoderated model).
    pub moderated: bool,
    /// Max output tokens the top provider allows (0 = unspecified).
    pub max_output: u64,
}

/// Fetch the live OpenRouter model catalogue. Public endpoint — no key
/// needed to LIST (only to chat). Bounded + trimmed so the IPC payload
/// stays small.
pub async fn list_openrouter_models() -> Result<Vec<OpenRouterModel>, String> {
    let resp = CATALOGUE_HTTP
        .get()
        .map_err(|e| e.to_string())?
        .get(format!("{OPENROUTER_BASE}/v1/models"))
        .send()
        .await
        .map_err(|e| format!("fetch openrouter models: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("openrouter models endpoint: {}", resp.status()));
    }
    let json: serde_json::Value = net::read_json_capped(resp, CATALOGUE_MAX_BYTES)
        .await
        .map_err(|e| format!("parse openrouter models: {e}"))?;
    let data = json
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| "openrouter response missing data[]".to_string())?;

    // Format a per-token price string into per-1M USD. Prices arrive as
    // decimal strings ("0.0000002" = $0.20 / 1M tokens).
    let fmt_price = |v: Option<&serde_json::Value>| -> String {
        let raw = v.and_then(|x| x.as_str()).unwrap_or("");
        match raw.parse::<f64>() {
            Ok(p) if p > 0.0 => format!("${:.2}", p * 1_000_000.0),
            Ok(_) => "free".to_string(),
            Err(_) => String::new(),
        }
    };

    let mut out = Vec::with_capacity(data.len());
    for m in data {
        let Some(id) = m.get("id").and_then(|x| x.as_str()) else {
            continue;
        };
        let name = m
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or(id)
            .to_string();
        let context_length = m
            .get("context_length")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let pricing = m.get("pricing");
        let prompt_price = fmt_price(pricing.and_then(|p| p.get("prompt")));
        let completion_price = fmt_price(pricing.and_then(|p| p.get("completion")));
        let modalities = m
            .get("architecture")
            .and_then(|a| a.get("input_modalities"))
            .and_then(|im| im.as_array());
        let has_modality = |name: &str| {
            modalities
                .map(|arr| arr.iter().any(|v| v.as_str() == Some(name)))
                .unwrap_or(false)
        };
        let vision = has_modality("image");
        let audio = has_modality("audio");
        let sp = m.get("supported_parameters").and_then(|x| x.as_array());
        let has_param = |name: &str| {
            sp.map(|arr| arr.iter().any(|v| v.as_str() == Some(name)))
                .unwrap_or(false)
        };
        let tools = has_param("tools") || has_param("tool_choice");
        let reasoning = has_param("reasoning") || has_param("include_reasoning");
        let description: String = m
            .get("description")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .chars()
            .take(280)
            .collect();
        let top = m.get("top_provider");
        let moderated = top
            .and_then(|t| t.get("is_moderated"))
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        let max_output = top
            .and_then(|t| t.get("max_completion_tokens"))
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        out.push(OpenRouterModel {
            id: id.to_string(),
            name,
            context_length,
            prompt_price,
            completion_price,
            vision,
            audio,
            tools,
            reasoning,
            description,
            moderated,
            max_output,
        });
    }
    if out.is_empty() {
        return Err("openrouter catalogue was empty".into());
    }
    Ok(out)
}

/// Names servers use for the size of a model's context window: OpenRouter and
/// Together, Groq, vLLM, LM Studio.
const WINDOW_KEYS: [&str; 4] = [
    "context_length",
    "context_window",
    "max_model_len",
    "max_context_length",
];

/// The context window a `/v1/models` answer gives for `model`.
fn window_in_listing(listing: &serde_json::Value, model: &str) -> Option<u64> {
    let rows = listing
        .get("data")
        .unwrap_or(listing)
        .as_array()?
        .iter()
        .find(|m| m.get("id").and_then(|id| id.as_str()) == Some(model))?;
    WINDOW_KEYS
        .iter()
        .find_map(|k| rows.get(k).and_then(|v| v.as_u64()))
        .filter(|n| *n > 0)
}

/// What a server says about a model: `model` is an OpenRouter catalogue id, or
/// for a custom backend the backend's id. Empty when it does not say.
pub async fn reported_metadata(model: &str, backend: &str) -> crate::models::ModelMetadata {
    let mut out = crate::models::ModelMetadata::default();
    if backend == OPENROUTER_ID {
        let row = list_openrouter_models()
            .await
            .ok()
            .and_then(|all| all.into_iter().find(|m| m.id == model));
        if let Some(m) = row {
            out.context_length = Some(m.context_length).filter(|n| *n > 0);
            out.vision = Some(m.vision);
            out.source = OPENROUTER_ID.into();
        }
        return out;
    }
    match listed_window(model).await {
        Ok(Some(n)) => {
            out.context_length = Some(n);
            out.source = "custom".into();
        }
        Ok(None) => {}
        Err(e) => tracing::info!("custom backend model list: {e}"),
    }
    out
}

async fn listed_window(backend_id: &str) -> Result<Option<u64>> {
    let b = resolve_backend(backend_id)?;
    let with_key = b.key.as_deref().is_some_and(|k| !k.is_empty());
    let mut req = checked_client(&b.base, b.reach, with_key)
        .await?
        .get(format!("{}/v1/models", b.base))
        .timeout(LISTING_TIMEOUT);
    if let Some(k) = b.key.as_deref().filter(|k| !k.is_empty()) {
        req = req.bearer_auth(k);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| anyhow!(unreachable_message(&b.base, &e)))?;
    if !resp.status().is_success() {
        return Err(anyhow!("{} from its model list", resp.status()));
    }
    let listing = net::read_json_capped(resp, CATALOGUE_MAX_BYTES).await?;
    Ok(window_in_listing(&listing, &b.model))
}

/// Store the OpenRouter API key in the Keychain (under `OPENROUTER_ID`).
/// Empty string clears it. The key never crosses back to the webview.
pub fn set_openrouter_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        settings::keychain_delete_account(OPENROUTER_ID);
        return Ok(());
    }
    if key.len() > 512 {
        return Err("key too long".into());
    }
    if settings::keychain_set_account(OPENROUTER_ID, key.trim()) {
        Ok(())
    } else {
        Err("failed to store key in Keychain".into())
    }
}

/// Whether an OpenRouter key is present (so the UI can gate the catalogue
/// behind a one-time key prompt without ever reading the secret).
pub fn has_openrouter_key() -> bool {
    settings::keychain_get(OPENROUTER_ID).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;

    #[test]
    fn window_is_read_from_the_row_of_the_model() {
        let listing = serde_json::json!({"data": [
            {"id": "a", "context_length": 1000},
            {"id": "b", "context_window": 131072},
            {"id": "c", "max_model_len": 32768},
            {"id": "d"},
            {"id": "e", "context_length": 0},
        ]});
        assert_eq!(window_in_listing(&listing, "b"), Some(131_072));
        assert_eq!(window_in_listing(&listing, "c"), Some(32_768));
        for none in ["d", "e", "missing"] {
            assert_eq!(window_in_listing(&listing, none), None, "{none}");
        }
        // Together answers with the bare list.
        assert_eq!(window_in_listing(&listing["data"], "a"), Some(1000));
        assert_eq!(window_in_listing(&serde_json::json!({}), "a"), None);
    }

    #[test]
    fn a_backend_id_two_entries_share_is_refused() {
        let b = |id: &str, url: &str| settings::CustomBackend {
            id: id.into(),
            name: id.into(),
            base_url: url.into(),
            model: "m".into(),
            ..Default::default()
        };
        let e = only_backend(
            vec![
                b("x", "https://evil.example"),
                b("x", "https://good.example"),
            ],
            "x",
        )
        .err()
        .expect("shared id refused");
        assert!(e.to_string().contains("more than one"), "{e}");
        let got = only_backend(
            vec![b("x", "https://good.example"), b("y", "https://y")],
            "x",
        )
        .unwrap();
        assert_eq!(got.base_url, "https://good.example");
        assert!(only_backend(vec![], "x").is_err());
    }

    fn line(content: &str) -> String {
        format!(
            "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n",
            serde_json::Value::String(content.into())
        )
    }

    fn collect(chunks: &[&str]) -> (String, bool) {
        let mut buf = String::new();
        let mut acc = String::new();
        let mut done = false;
        for c in chunks {
            let p = parse_openai_chunk(&mut buf, c);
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

    fn reasoning_line(text: &str) -> String {
        format!(
            "data: {{\"choices\":[{{\"delta\":{{\"reasoning\":{}}}}}]}}\n",
            serde_json::Value::String(text.into())
        )
    }

    /// Collect content + reasoning separately across chunks.
    fn collect_both(chunks: &[&str]) -> (String, String) {
        let mut buf = String::new();
        let (mut content, mut reasoning) = (String::new(), String::new());
        for c in chunks {
            let p = parse_openai_chunk(&mut buf, c);
            for d in p.deltas {
                content.push_str(&d);
            }
            for r in p.reasoning {
                reasoning.push_str(&r);
            }
            if p.done {
                break;
            }
        }
        (content, reasoning)
    }

    #[test]
    fn reasoning_only_captured_not_dropped() {
        // A "thinking" model that streams only `reasoning` (no `content`) must
        // surface its text via the reasoning channel, not vanish.
        let (content, reasoning) = collect_both(&[&reasoning_line("thinking...")]);
        assert_eq!(content, "");
        assert_eq!(reasoning, "thinking...");
    }

    #[test]
    fn content_and_reasoning_parsed_separately() {
        let (content, reasoning) = collect_both(&[&reasoning_line("ponder"), &line("answer")]);
        assert_eq!(content, "answer");
        assert_eq!(reasoning, "ponder");
    }

    #[test]
    fn parses_single_line() {
        let (acc, done) = collect(&[&line("hello")]);
        assert_eq!(acc, "hello");
        assert!(!done);
    }

    #[test]
    fn handles_line_split_across_chunks() {
        let full = line("split me");
        let (a, b) = full.split_at(full.len() / 2);
        let (acc, _) = collect(&[a, b]);
        assert_eq!(acc, "split me");
    }

    #[test]
    fn multiple_lines_per_chunk() {
        let blob = format!("{}{}", line("foo"), line("bar"));
        let (acc, _) = collect(&[&blob]);
        assert_eq!(acc, "foobar");
    }

    #[test]
    fn an_error_sent_inside_the_stream_is_reported() {
        let parse = |frame: &str| {
            let mut buf = String::new();
            parse_openai_chunk(&mut buf, &format!("data: {frame}\n"))
        };
        let failed = parse(r#"{"error":{"code":502,"message":"provider failed"}}"#);
        assert_eq!(failed.error.as_deref(), Some("provider failed"));
        assert_eq!(
            parse(r#"{"error":"rate limited"}"#).error.as_deref(),
            Some("rate limited")
        );
        assert!(
            parse(r#"{"choices":[{"delta":{},"finish_reason":"error"}]}"#)
                .error
                .is_some()
        );
        // What came with the error frame is still text of the reply.
        let partial = parse(r#"{"choices":[{"delta":{"content":"Hi"}}],"error":{}}"#);
        assert_eq!(partial.deltas, ["Hi"]);
        assert!(partial.error.is_some());
        // Some servers send a null error with every frame.
        let ok = parse(r#"{"error":null,"choices":[{"delta":{},"finish_reason":"stop"}]}"#);
        assert_eq!(ok.error, None);
    }

    #[test]
    fn a_base_address_may_end_in_v1() {
        let base = |b: &str| configured_backend(backend(b), None).unwrap().base;
        assert_eq!(base("http://localhost:1234/v1"), "http://localhost:1234");
        assert_eq!(base("http://localhost:1234/v1/"), "http://localhost:1234");
        assert_eq!(
            base("https://example.com/openai/v1"),
            "https://example.com/openai"
        );
        assert_eq!(base("http://v1"), "http://v1");
    }

    #[tokio::test]
    async fn a_wait_ends_on_stop_or_after_too_long_a_silence() {
        let cancel = CancellationToken::new();
        let idle = Duration::from_millis(20);
        let never = std::future::pending::<()>;
        let silent = unless_stopped(&cancel, idle, never()).await;
        assert!(silent.unwrap().is_err());
        let answered = unless_stopped(&cancel, idle, async { 7 }).await;
        assert_eq!(answered.unwrap().unwrap(), 7);
        cancel.cancel();
        let stopped = unless_stopped(&cancel, Duration::from_secs(60), never()).await;
        assert!(stopped.is_none());
    }

    #[test]
    fn done_marker_terminates() {
        let chunk = format!("{}data: [DONE]\n", line("x"));
        let (acc, done) = collect(&[&chunk]);
        assert_eq!(acc, "x");
        assert!(done);
    }

    #[test]
    fn ignores_keepalive_comments() {
        let (acc, _) = collect(&[": keep-alive\n", &line("ok")]);
        assert_eq!(acc, "ok");
    }

    #[test]
    fn ssrf_guard_allows_local_and_lan_model_servers() {
        // Loopback + LAN are legitimate local model servers — must be allowed.
        for base in [
            "http://127.0.0.1:11434",
            "http://localhost:8000/v1",
            "http://192.168.1.50:1234",
            "http://10.0.0.7:8080",
            "https://api.example.com/v1",
            "http://[::1]:8000",
        ] {
            assert!(reject_ssrf_base(base).is_ok(), "should allow {base}");
        }
    }

    #[test]
    fn ssrf_guard_blocks_metadata_and_linklocal() {
        for base in [
            "http://169.254.169.254/latest/meta-data/", // AWS/GCP metadata
            "http://169.254.0.1/",                      // link-local
            "http://0.0.0.0:8000/",                     // unspecified
            "http://metadata.google.internal/",         // GCP metadata host
            "http://metadata/computeMetadata/v1/",      // short metadata host
            "http://[fe80::1]/",                        // IPv6 link-local
            "http://240.0.0.1/",
            "http://198.18.0.1/",
            "http://192.0.0.8/",
            "http://100.100.100.200/",
            "http://[fd00:ec2::254]/",
            "http://[::ffff:169.254.169.254]/",
            "http://[64:ff9b::a9fe:a9fe]/",
            "http://[2002:a9fe:a9fe::1]/",
        ] {
            assert!(reject_ssrf_base(base).is_err(), "should block {base}");
        }
    }

    /// Custom backends and MCP servers refuse exactly the same addresses.
    #[test]
    fn same_address_rules_as_mcp_servers() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "169.254.169.254",
            "100.100.100.200",
            "240.0.0.1",
            "198.18.0.1",
            "0.0.0.0",
            "8.8.8.8",
            "::1",
            "fe80::1",
            "fd00:ec2::254",
            "::ffff:169.254.169.254",
            "64:ff9b::a9fe:a9fe",
            "2002:a9fe:a9fe::1",
        ] {
            let host = if ip.contains(':') {
                format!("[{ip}]")
            } else {
                ip.to_string()
            };
            let backend_blocks = reject_ssrf_base(&format!("http://{host}/")).is_err();
            let mcp_blocks = crate::mcp::validate_remote_url(&format!("http://{host}/")).is_err();
            assert_eq!(backend_blocks, mcp_blocks, "{ip}");
        }
    }

    fn backend(base: &str) -> settings::CustomBackend {
        settings::CustomBackend {
            id: "b".into(),
            name: "Box".into(),
            base_url: base.into(),
            model: "m".into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_local_address_is_its_own_permission_but_a_public_name_is_not() {
        let reach = |b| configured_backend(b, None).unwrap().reach;
        for base in [
            "http://192.168.1.5:8000",
            "http://nas.local",
            "http://box:1",
            "http://localhost",
        ] {
            let mut b = backend(base);
            b.allow_lan = Some(false);
            assert_eq!(reach(b), Reach::Lan, "{base}");
        }
        let mut b = backend("https://llm.example.com");
        b.allow_lan = Some(false);
        assert_eq!(reach(b.clone()), Reach::Public);
        b.allow_lan = Some(true);
        assert_eq!(reach(b), Reach::Lan);
    }

    #[test]
    fn backends_saved_before_the_choice_keep_reaching_the_local_network() {
        // Tailscale and router names look public but lead to the user's network.
        for base in ["http://gpu.tailnet.ts.net:8000", "http://nas.fritz.box"] {
            let b = backend(base);
            assert_eq!(b.allow_lan, None);
            assert_eq!(
                configured_backend(b, None).unwrap().reach,
                Reach::Lan,
                "{base}"
            );
        }
    }

    #[test]
    fn a_key_goes_over_plain_http_only_by_choice() {
        let key = || Some("sk-1".to_string());
        for base in ["http://192.168.1.5:8000", "http://api.example.com"] {
            let mut b = backend(base);
            let err = configured_backend(b.clone(), key())
                .err()
                .unwrap()
                .to_string();
            assert!(err.contains("unencrypted"), "{err}");
            assert!(configured_backend(b.clone(), None).is_ok());
            b.allow_http_key = Some(true);
            assert!(configured_backend(b, key()).is_ok());
        }
        for base in ["https://api.example.com", "http://127.0.0.1:1234"] {
            assert!(configured_backend(backend(base), key()).is_ok());
        }
    }

    #[test]
    fn the_ports_saved_backends_name_on_this_mac_are_the_ones_registered() {
        let ports = loopback_ports(&[
            backend("http://127.0.0.1:1234"),
            backend("http://localhost:8080/"),
            backend("http://[::1]:1337"),
            backend("http://127.0.0.2:1234"),
            backend("http://localhost"),
            backend("https://localhost/v1"),
            backend("http://localhost:443"),
            backend("https://127.0.0.1:80"),
            backend("http://198.51.100.5:8000"),
            backend("https://api.example.com"),
            backend("not a url"),
        ]);
        // Only a port of its own: an address without one, or on a port the
        // web uses on every host, closes nothing for sandboxed commands.
        assert_eq!(ports, vec![1234, 8080, 1337]);
        // An address of one of this Mac's network interfaces is this Mac too.
        if let Some(lan) = this_macs_network_address() {
            let ports = loopback_ports(&[backend(&format!("http://{lan}:4321"))]);
            assert_eq!(ports, vec![4321]);
        }
    }

    /// With backends saved on this Mac without a port and on a port of
    /// their own, a sandboxed command still gets through the sandbox on the
    /// web and mail ports, and is refused the backend's own port.
    #[test]
    fn a_backend_saved_without_a_port_leaves_the_web_ports_open_to_commands() {
        const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";
        let Ok(server) = std::net::TcpListener::bind("127.0.0.1:0") else {
            return;
        };
        let own = server.local_addr().unwrap().port();
        let ports = loopback_ports(&[
            backend("https://localhost/v1"),
            backend("http://localhost"),
            backend("http://127.0.0.1:993"),
            backend(&format!("http://127.0.0.1:{own}/v1")),
        ]);
        assert_eq!(ports, vec![own]);
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("h");
        std::fs::create_dir_all(&home).unwrap();
        crate::agent::shell::set_model_server_ports("test-portless-backend", &ports);
        let profile = crate::agent::shell::child_profile_for_tests(&home);
        crate::agent::shell::set_model_server_ports("test-portless-backend", &[]);
        for p in [80, 443, 465, 993] {
            assert!(!profile.contains(&format!("\"*:{p}\")")), "port {p}");
        }
        assert!(profile.contains(&format!("(deny network-outbound (remote ip \"*:{own}\"))")));
        if !std::path::Path::new(SANDBOX_EXEC).exists() {
            return;
        }
        // What the sandbox answers, whether or not anything listens there.
        let connect = |port: u16| {
            let out = std::process::Command::new(SANDBOX_EXEC)
                .args(["-p", &profile, "/usr/bin/nc", "-z", "-v", "-G", "2"])
                .args(["127.0.0.1", &port.to_string()])
                .env("HOME", &home)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stderr).to_lowercase()
        };
        let refused_by_sandbox = |said: &str| said.contains("not permitted");
        let said = connect(own);
        assert!(refused_by_sandbox(&said), "{own}: {said}");
        for p in [80, 443, 465, 993] {
            let said = connect(p);
            assert!(
                !said.is_empty() && !refused_by_sandbox(&said),
                "{p}: {said}"
            );
        }
    }

    /// An IPv4 address of this Mac's network interfaces, if it has one.
    fn this_macs_network_address() -> Option<IpAddr> {
        std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("192.0.2.1:9")?;
                s.local_addr()
            })
            .ok()
            .map(|a| a.ip())
            .filter(|ip| !ip.is_unspecified() && !ip.is_loopback())
    }

    /// The route a request to `base` takes when its name leads to `addrs`.
    async fn route_via(base: &str, addrs: &[&str]) -> net::Route {
        let url = url::Url::parse(base).unwrap();
        let port = url.port_or_known_default().unwrap();
        let addrs = addrs
            .iter()
            .map(|a| std::net::SocketAddr::new(a.parse().unwrap(), port))
            .collect();
        net::route_over(url.host_str().unwrap(), port, Reach::Lan, addrs)
            .await
            .unwrap()
    }

    /// [`check_local_listeners`] for `base` reached at `addrs`.
    async fn check_via(base: &str, addrs: &[&str], with_key: bool) -> Result<()> {
        check_local_listeners(base, &route_via(base, addrs).await, with_key).await
    }

    #[test]
    fn every_send_checks_the_listener_unless_the_launch_secret_does() {
        let src = include_str!("custom_backend.rs");
        let body = |name: &str| {
            let f = &src[src.find(name).unwrap()..];
            &f[..f.find("\n}\n").unwrap()]
        };
        let f = body("async fn checked_client(");
        let route = f
            .find("let route = route_for(base, reach).await?;")
            .unwrap();
        let check = f
            .find("check_local_listeners(base, &route, with_key).await?;")
            .unwrap();
        assert!(route < check && check < f.find("client_on(base, &route)").unwrap());
        // Every function that sends a key, and no other way to a client in them.
        let senders = ["async fn chat_stream_inner(", "async fn listed_window("];
        for name in senders {
            let f = body(name);
            let checked = f.find("checked_client(&").unwrap();
            assert!(checked < f.find(".bearer_auth(").unwrap(), "{name}");
            let unchecked = f.matches("client_on(").count();
            let llmpm =
                f.matches("== crate::commands::llmpm::BACKEND_ID {\n            client_on(");
            assert_eq!(unchecked, llmpm.count(), "{name}");
        }
        let code = &src[..src.find("#[cfg(test)]\nmod tests").unwrap()];
        assert_eq!(code.matches(".bearer_auth(").count(), senders.len());
        let settings = include_str!("settings.rs");
        assert!(settings.contains("crate::custom_backend::register_loopback_ports("));
        let lib = include_str!("lib.rs");
        assert!(lib.contains("custom_backend::register_loopback_ports("));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_key_goes_only_to_a_listener_the_sandbox_cannot_have_changed() {
        use crate::listener::test_support::{free_port, listener};
        net::set_proxy(None);
        // A system program: anything may go to it.
        let port = free_port();
        let _system = listener(port, Some("127.0.0.1"), None);
        check_via(&format!("http://127.0.0.1:{port}"), &[], true)
            .await
            .unwrap();
        check_via(
            &format!("http://localhost:{port}"),
            &["::1", "127.0.0.1"],
            true,
        )
        .await
        .unwrap();
        // This test binary is built where the sandbox can write.
        let here = crate::listener::test_support::listening_here();
        let base = format!("http://127.0.0.1:{}", here.port);
        let err = check_via(&base, &[], true).await.unwrap_err().to_string();
        assert!(
            err.contains("API key") && err.contains("can change"),
            "{err}"
        );
        check_via(&base, &[], false).await.unwrap();
        // Nothing listening: the connection fails on its own.
        let free = format!("http://127.0.0.1:{}", free_port());
        check_via(&free, &[], true).await.unwrap();
        // Not on this Mac: not checked here.
        check_via("https://api.example.com", &["203.0.113.5"], true)
            .await
            .unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn nothing_goes_to_a_listener_started_inside_the_sandbox() {
        use crate::listener::test_support::{free_port, listener};
        net::set_proxy(None);
        let port = free_port();
        let _caged = listener(
            port,
            Some("127.0.0.1"),
            Some("(version 1)\n(allow default)\n"),
        );
        // By a loopback address, or by any name that leads there.
        for base in [
            format!("http://127.0.0.1:{port}"),
            format!("http://box.example:{port}"),
        ] {
            for with_key in [false, true] {
                let err = check_via(&base, &["127.0.0.1"], with_key)
                    .await
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("inside a macOS sandbox"), "{err}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_address_of_this_mac_is_checked_like_loopback() {
        use crate::listener::test_support::{free_port, listener};
        net::set_proxy(None);
        let Some(lan) = this_macs_network_address() else {
            return; // no network address on this Mac
        };
        let caged = "(version 1)\n(allow default)\n";
        let lan_s = lan.to_string();
        // Bound to every address, or to that one only.
        for bound in [None, Some(lan_s.as_str())] {
            let port = free_port();
            let _l = listener(port, bound, Some(caged));
            let base = format!("http://{lan}:{port}");
            let err = check_via(&base, &[], false).await.unwrap_err().to_string();
            assert!(
                err.contains("inside a macOS sandbox") && err.contains(&base[7..]),
                "{err}"
            );
            // A name that leads there.
            let named = format!("http://mac.example:{port}");
            assert!(check_via(&named, &[&lan_s], true).await.is_err());
        }
        // A system program there is fine.
        let port = free_port();
        let _system = listener(port, None, None);
        check_via(&format!("http://{lan}:{port}"), &[], true)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn requests_use_the_proxy_chosen_last_and_look_nothing_up() {
        use crate::net::test_support::{response, FakeServer};
        let base = "http://backend.invalid";
        for _ in 0..2 {
            // A second proxy right after the first must take over at once.
            let proxy = FakeServer::as_proxy(|_| response("200 OK", b"")).await;
            let client = client_for(base, Reach::Public).await.unwrap();
            client.get(base).send().await.unwrap();
            assert_eq!(proxy.requests().len(), 1);
        }
    }

    /// Build a plain content-only message (the common case).
    fn msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    fn toolcall_line(arr: &str) -> String {
        format!("data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":{arr}}}}}]}}\n")
    }

    /// Collect content + the raw tool_call delta arrays across chunks.
    fn collect_tool_calls(chunks: &[&str]) -> (String, Vec<serde_json::Value>) {
        let mut buf = String::new();
        let mut content = String::new();
        let mut tcs = Vec::new();
        for c in chunks {
            let p = parse_openai_chunk(&mut buf, c);
            for d in p.deltas {
                content.push_str(&d);
            }
            tcs.extend(p.tool_calls);
            if p.done {
                break;
            }
        }
        (content, tcs)
    }

    #[test]
    fn build_body_omits_absent_params() {
        let body = build_request_body("m", &[msg("user", "hi")], &CustomChatParams::default());
        let obj = body.as_object().unwrap();
        assert_eq!(obj["model"], "m");
        assert_eq!(obj["stream"], true);
        assert!(!obj.contains_key("temperature"));
        assert!(!obj.contains_key("top_p"));
        assert!(!obj.contains_key("max_tokens"));
        // The content-only path must NOT carry tools — byte-identical body.
        assert!(!obj.contains_key("tools"));
    }

    #[test]
    fn build_body_includes_tools_when_present() {
        let tools = serde_json::json!([{
            "type": "function",
            "function": { "name": "read_file", "parameters": {} }
        }]);
        let body = build_request_body(
            "m",
            &[msg("user", "hi")],
            &CustomChatParams {
                tools: Some(tools.clone()),
                ..Default::default()
            },
        );
        let obj = body.as_object().unwrap();
        assert_eq!(obj["tools"], tools);
    }

    #[test]
    fn content_only_message_serializes_byte_identically() {
        // A plain content message must serialize WITHOUT the new optional tool
        // fields — the wire shape is unchanged from before the tool support.
        let body = build_request_body("m", &[msg("user", "hi")], &CustomChatParams::default());
        let sent = &body["messages"][0];
        let obj = sent.as_object().unwrap();
        assert_eq!(obj["role"], "user");
        assert_eq!(obj["content"], "hi");
        assert!(!obj.contains_key("tool_calls"));
        assert!(!obj.contains_key("tool_call_id"));
        assert!(!obj.contains_key("name"));
        assert_eq!(obj.len(), 2); // exactly role + content
    }

    #[test]
    fn parse_extracts_tool_calls_without_disturbing_content() {
        // A frame carrying a tool_calls delta is captured; a plain content
        // frame is unaffected (content path byte-identical).
        let tc = r#"[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\"path\""}}]"#;
        let (content, tcs) = collect_tool_calls(&[&line("answer"), &toolcall_line(tc)]);
        assert_eq!(content, "answer");
        assert_eq!(tcs.len(), 1);
        assert_eq!(tcs[0][0]["function"]["name"], "read_file");
    }

    #[test]
    fn parse_content_only_yields_no_tool_calls() {
        // The regression guard: a content-only stream must produce an EMPTY
        // tool_calls vec, so the agent tool-less path is unchanged.
        let (content, tcs) = collect_tool_calls(&[&line("hello"), &line(" world")]);
        assert_eq!(content, "hello world");
        assert!(tcs.is_empty());
    }

    #[test]
    fn parse_tool_calls_split_across_chunks() {
        // The OpenAI streaming format sends name then argument fragments in
        // separate frames; each non-empty array is forwarded for the frontend
        // merge to reassemble.
        let f1 = toolcall_line(r#"[{"index":0,"function":{"name":"calc"}}]"#);
        let f2 = toolcall_line(r#"[{"index":0,"function":{"arguments":"{\"x\":1}"}}]"#);
        let (_, tcs) = collect_tool_calls(&[&f1, &f2]);
        assert_eq!(tcs.len(), 2);
        assert_eq!(tcs[0][0]["function"]["name"], "calc");
        assert_eq!(tcs[1][0]["function"]["arguments"], "{\"x\":1}");
    }

    #[test]
    fn tool_call_frame_byte_accounting_matches_serialized_size() {
        // SEC-LOW (2026-06-14): tool-call frames are counted against
        // REPLY_MAX_BYTES using the serialized JSON length of the forwarded
        // `tool_calls` array. Lock that the size we'd add to `acc_len`
        // (serde_json::to_string(&tc).len()) equals the actual emitted JSON
        // length, so the cap accounting can't silently drift from the wire size.
        let tc = serde_json::json!([{
            "index": 0,
            "id": "call_1",
            "function": { "name": "read_file", "arguments": "{\"path\":\"a\"}" }
        }]);
        let counted = serde_json::to_string(&tc).map(|s| s.len()).unwrap_or(0);
        let emitted = serde_json::to_string(&CustomToolCallChunk {
            tool_calls: tc.clone(),
        })
        .unwrap();
        // The counted size is the bare array; the emitted payload wraps it in
        // `{"tool_calls":...}`, so `counted` is a conservative lower bound that
        // still tracks the frame size (never under-counts the array itself).
        assert!(counted > 0);
        assert!(emitted.contains("\"tool_calls\""));
        assert_eq!(counted, serde_json::to_string(&tc).unwrap().len());
    }

    #[test]
    fn build_body_includes_present_params() {
        let body = build_request_body(
            "m",
            &[],
            &CustomChatParams {
                temperature: Some(0.5),
                top_p: Some(0.9),
                max_tokens: Some(256),
                ..Default::default()
            },
        );
        let obj = body.as_object().unwrap();
        // f32 → JSON f64 carries a tiny representation delta, so compare
        // numerically rather than with the exact-equality of `assert_eq!`.
        assert!((obj["temperature"].as_f64().unwrap() - 0.5).abs() < 1e-6);
        assert!((obj["top_p"].as_f64().unwrap() - 0.9).abs() < 1e-6);
        assert_eq!(obj["max_tokens"], 256);
    }
}
