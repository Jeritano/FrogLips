//! Messaging gateway — run the Froglips agent over chat platforms.
//!
//! Multi-channel: each enabled channel runs its own supervised tokio task that
//! produces `messaging://inbound` events; the FRONTEND runs the agent (under a
//! read-only safe-tools policy) and replies via `messaging_send`, which this
//! module routes to the right platform. Connectors live in sibling files
//! (telegram/matrix/discord/slack/mattermost/email) and only do platform I/O.
//!
//! SAFETY (remote input -> local agent): every connector funnels inbound through
//! `accept()` here, which enforces the per-channel allowed-sender allowlist + a
//! per-sender rate limit before anything is emitted, and `room_allowed()`,
//! which admits direct messages only unless the channel opted in to groups
//! (and then only when the bot is mentioned). The gateway refuses to start a
//! channel with an empty allowlist (fail closed). Replies are sent only to a
//! conversation an allowed sender opened, with links defanged. Secrets (bot
//! tokens / passwords) live in the Keychain (`messaging:<channel>`), never in
//! events or settings, and are scrubbed from every status and error string.

mod discord;
mod email;
mod mail_auth;
mod matrix;
mod mattermost;
mod slack;
mod telegram;
mod transport;

use std::collections::{HashMap, HashSet};
use std::panic::AssertUnwindSafe;

use futures::FutureExt;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::task::JoinHandle;

const RATE_MAX: u32 = 20;
const RATE_WINDOW_SECS: i64 = 60;
/// Longest inbound text handed to the agent.
const MAX_INBOUND_CHARS: usize = 20_000;
/// How long a conversation stays eligible for replies after its last message.
const SEEN_TTL_SECS: i64 = 24 * 3600;

/// The channels the gateway knows how to run.
pub const CHANNELS: &[&str] = &[
    "telegram",
    "matrix",
    "discord",
    "slack",
    "mattermost",
    "email",
];

#[derive(Clone, Serialize, Default)]
pub struct ChannelStatus {
    pub channel: String,
    pub running: bool,
    pub bot_username: Option<String>,
    pub last_error: Option<String>,
    pub started_at: i64,
    pub messages_accepted: u64,
    pub messages_blocked: u64,
    pub allowed_count: usize,
}

struct Registry {
    status: HashMap<String, ChannelStatus>,
    tasks: HashMap<String, JoinHandle<()>>,
    rate: HashMap<String, (i64, u32)>, // key "channel:sender" -> (window_start, count)
    cfg_fp: HashMap<String, String>,   // channel -> config fingerprint (for hot-reload)
    /// channel -> secret strings to scrub from status text.
    secrets: HashMap<String, Vec<String>>,
    /// (channel, target, sender) conversations opened by an accepted message.
    seen: HashMap<String, i64>,
}

static REG: Lazy<Mutex<Registry>> = Lazy::new(|| {
    Mutex::new(Registry {
        status: HashMap::new(),
        tasks: HashMap::new(),
        rate: HashMap::new(),
        cfg_fp: HashMap::new(),
        secrets: HashMap::new(),
        seen: HashMap::new(),
    })
});

/// Install the process-wide rustls provider once, before any networking, so
/// libraries that use the process default get the same provider as the
/// explicit messaging TLS configuration.
pub fn install_tls_provider() {
    let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();
}

/// Exponential backoff with jitter for connector reconnect loops. Starts at 1s,
/// doubles per failure up to a 60s cap, with ±20% jitter so connectors (or
/// multiple app instances) don't reconnect in lockstep and hammer an endpoint
/// during an outage (review M2). Call `reset()` after a successful cycle.
pub struct Backoff {
    attempt: u32,
}

impl Default for Backoff {
    fn default() -> Self {
        Self::new()
    }
}

impl Backoff {
    pub fn new() -> Self {
        Self { attempt: 0 }
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }

    /// Sleep for the current backoff interval, then advance toward the cap.
    pub async fn sleep(&mut self) {
        const BASE_MS: u64 = 1000;
        const CAP_MS: u64 = 60_000;
        let shift = self.attempt.min(6);
        let capped = BASE_MS.saturating_mul(1u64 << shift).min(CAP_MS);
        // ±20% jitter via a single best-effort random byte.
        let mut b = [0u8; 1];
        let frac = if getrandom::getrandom(&mut b).is_ok() {
            b[0] as u64
        } else {
            128
        };
        let span = capped / 5; // 20%
        let delay = capped.saturating_sub(span) + (span * 2 * frac / 255);
        if self.attempt < 6 {
            self.attempt += 1;
        }
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
    }
}

/// Validate + normalize a user-configured server base URL (Matrix homeserver,
/// Mattermost server). Rejects plaintext `http://` to a non-localhost host —
/// that would send the bearer token in clear and invites trivial SSRF to
/// internal services (review M7). A bare host with no scheme is assumed https.
/// Returns the trimmed base with any trailing '/' removed.
pub fn normalize_base_url(raw: &str) -> Result<String, String> {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        return Err("empty server url".into());
    }
    let lower = t.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("http://") {
        let host = rest.split(['/', ':']).next().unwrap_or("");
        let is_local = host == "localhost"
            || host == "127.0.0.1"
            || host == "::1"
            || host.ends_with(".localhost");
        if !is_local {
            return Err(format!(
                "refusing plaintext http:// to '{host}' — use https:// (http is only allowed to localhost)"
            ));
        }
    }
    Ok(t.to_string())
}

/// Fingerprint a channel's effective config (token + allowlist + non-secret
/// fields + egress proxy) so `start()` can detect that a running channel's
/// settings changed and respawn it with the new config instead of no-oping
/// (review M1). The token is SHA-256'd, never retained in the clear.
fn cfg_fingerprint(token: &str, allowed: &HashSet<String>, fields: &Value) -> String {
    use sha2::{Digest, Sha256};
    let mut ids: Vec<&str> = allowed.iter().map(String::as_str).collect();
    ids.sort_unstable();
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    h.update([0u8]);
    for id in ids {
        h.update(id.as_bytes());
        h.update([0u8]);
    }
    h.update(serde_json::to_vec(fields).unwrap_or_default());
    h.update([0u8]);
    h.update(crate::net::proxy_url().unwrap_or_default().as_bytes());
    format!("{:x}", h.finalize())
}

/// Split text into <=`max`-char chunks on char boundaries (prefer newline).
/// Shared by connectors whose platforms cap message length.
pub fn chunk(text: &str, max: usize) -> Vec<String> {
    if text.chars().count() <= max {
        return vec![text.to_string()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    for line in text.split_inclusive('\n') {
        if cur.chars().count() + line.chars().count() > max {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            if line.chars().count() > max {
                let mut piece = String::new();
                for ch in line.chars() {
                    if piece.chars().count() >= max {
                        out.push(std::mem::take(&mut piece));
                    }
                    piece.push(ch);
                }
                if !piece.is_empty() {
                    cur = piece;
                }
                continue;
            }
        }
        cur.push_str(line);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ── Reply sanitising ────────────────────────────────────────────────────────

fn is_dot(c: char) -> bool {
    matches!(c, '.' | '\u{3002}' | '\u{FF0E}' | '\u{FF61}')
}

fn is_host_char(c: char) -> bool {
    c.is_alphanumeric() || c == '-' || c == '_' || is_dot(c)
}

/// File extensions that are not top-level domains, so names like
/// `vite.config.ts` are left readable.
const NOT_TLDS: &[&str] = &[
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "toml", "yaml", "yml", "lock", "txt", "log",
    "cfg", "conf", "ini", "env", "gz", "tgz", "bz2", "xz", "html", "htm", "css", "scss", "map",
    "svg", "png", "jpg", "jpeg", "gif", "webp", "pdf", "csv", "tsv", "xml", "hpp", "cpp", "java",
    "kt", "swift", "rb", "php", "lua", "sql", "wasm", "bin", "exe", "dll", "dylib", "plist", "bak",
    "tmp", "orig", "patch", "diff", "mdx", "rst", "go", "vue", "svelte", "proto", "gradle",
];

fn is_ipv4_labels(labels: &[&str]) -> bool {
    labels.len() == 4
        && labels
            .iter()
            .all(|l| !l.is_empty() && l.len() <= 3 && l.parse::<u16>().is_ok_and(|n| n <= 255))
}

/// Whether a run of host characters would be turned into a live link that a
/// platform or mail scanner could fetch while carrying data.
fn should_defang(
    run: &str,
    after_scheme: bool,
    prev: Option<char>,
    next: Option<char>,
    next2: Option<char>,
) -> bool {
    let trimmed = run.trim_matches(|c: char| is_dot(c) || c == '-' || c == '_');
    if !trimmed.chars().any(is_dot) {
        return false;
    }
    let labels: Vec<&str> = trimmed.split(is_dot).collect();
    if labels.iter().any(|l| l.is_empty()) {
        return false;
    }
    let last = labels[labels.len() - 1];
    let tld_like = last.chars().count() >= 2
        && last.chars().all(char::is_alphabetic)
        && !NOT_TLDS.contains(&last.to_lowercase().as_str());
    if !(tld_like || is_ipv4_labels(&labels)) {
        return false;
    }
    let has_path = matches!(next, Some('/' | '?' | '#' | '\\'))
        || (next == Some(':') && next2.is_some_and(|c| c.is_ascii_digit()));
    if after_scheme || has_path {
        return true;
    }
    if prev == Some('@') {
        // The domain of an e-mail address: rendered as mailto, never fetched.
        return false;
    }
    labels.len() >= 3 || labels[0].eq_ignore_ascii_case("www")
}

/// Neutralise links in a remote reply so neither the chat platform nor a mail
/// scanner can fetch a URL the model wrote: `://` becomes `[:]//` and the dots
/// of any host that carries a path, subdomain or scheme become `[.]`. Invisible
/// characters that could hide a link from this pass are removed. The text stays
/// readable for a person.
pub fn defang_reply(text: &str) -> String {
    let chars: Vec<char> = text
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}' | '\u{00AD}'
            )
        })
        .collect();
    let n = chars.len();
    let mut out = String::with_capacity(text.len() + 16);
    let mut i = 0;
    while i < n {
        let c = chars[i];
        if c == ':' && i + 2 < n && chars[i + 1] == '/' && chars[i + 2] == '/' {
            out.push_str("[:]//");
            i += 3;
            continue;
        }
        if is_host_char(c) {
            let start = i;
            while i < n && is_host_char(chars[i]) {
                i += 1;
            }
            let run: String = chars[start..i].iter().collect();
            let after_scheme = start >= 3 && chars[start - 3..start] == [':', '/', '/'];
            let prev = start.checked_sub(1).map(|p| chars[p]);
            if should_defang(
                &run,
                after_scheme,
                prev,
                chars.get(i).copied(),
                chars.get(i + 1).copied(),
            ) {
                for ch in run.chars() {
                    if is_dot(ch) {
                        out.push_str("[.]");
                    } else {
                        out.push(ch);
                    }
                }
            } else {
                out.push_str(&run);
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

// ── Secret scrubbing ────────────────────────────────────────────────────────

static SECRET_PATTERNS: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
    vec![
        (Regex::new(r" for url \([^)]*\)").expect("regex"), ""),
        (
            Regex::new(r"(?i)bot\d{3,}:[A-Za-z0-9_-]{10,}").expect("regex"),
            "bot<redacted>",
        ),
        (
            Regex::new(r"xox[a-z]-[A-Za-z0-9-]{8,}").expect("regex"),
            "<redacted>",
        ),
        (
            Regex::new(r"xapp-[A-Za-z0-9-]{8,}").expect("regex"),
            "<redacted>",
        ),
    ]
});

/// The pieces of a stored channel secret worth scrubbing (Slack stores two).
fn secret_pieces(token: &str) -> Vec<String> {
    token
        .split('|')
        .map(str::trim)
        .filter(|s| s.len() >= 6)
        .map(String::from)
        .collect()
}

/// Remove secrets and request URLs from text bound for the UI, logs or errors.
pub fn scrub(text: &str, secrets: &[String]) -> String {
    let mut s = text.to_string();
    for sec in secrets {
        if sec.len() >= 6 {
            s = s.replace(sec.as_str(), "<redacted>");
        }
    }
    for (re, rep) in SECRET_PATTERNS.iter() {
        s = re.replace_all(&s, *rep).into_owned();
    }
    s
}

/// Format a reqwest error without the request URL (which can embed a token).
pub fn net_err(what: &str, e: reqwest::Error) -> String {
    scrub(&format!("{what}: {}", e.without_url()), &[])
}

// ── Gateway context + gates ─────────────────────────────────────────────────

/// Context handed to a connector's `run`: the platform secret, the allowlist,
/// and the channel-specific non-secret config (urls/hosts) as JSON.
#[derive(Clone)]
pub struct GwCtx {
    pub app: AppHandle,
    pub channel: String,
    pub token: String,
    pub allowed: HashSet<String>,
    pub fields: Value,
}

/// Inbound message emitted to the frontend (camelCase for JS). `target` is the
/// opaque reply destination the connector will route a `send` back to.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Inbound {
    channel: String,
    target: String,
    sender: String,
    sender_name: String,
    text: String,
}

/// Allowlist + rate-limit gate. Connectors MUST call this before emitting; it
/// returns true only for an allowed, non-rate-limited sender, and updates the
/// blocked/accepted counters either way.
pub fn accept(ctx: &GwCtx, sender: &str) -> bool {
    if !ctx.allowed.contains(sender) {
        bump_blocked(&ctx.channel);
        return false;
    }
    let now = now_unix();
    let key = format!("{}:{}", ctx.channel, sender);
    let mut r = REG.lock();
    // Bound the map: evict windows older than the rate window so it can't grow
    // O(every sender ever) over the life of a long-running desktop process
    // (review H1/H2). Only sweeps when the map is non-trivially large.
    if r.rate.len() > 256 {
        r.rate
            .retain(|_, (start, _)| now - *start < RATE_WINDOW_SECS);
    }
    let e = r.rate.entry(key).or_insert((now, 0));
    if now - e.0 >= RATE_WINDOW_SECS {
        *e = (now, 0);
    }
    if e.1 >= RATE_MAX {
        drop(r);
        bump_blocked(&ctx.channel);
        return false;
    }
    e.1 += 1;
    true
}

/// True when the channel opted in to answering in group rooms.
pub fn groups_allowed(fields: &Value) -> bool {
    fields
        .get("allow_groups")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Room gate. Direct messages pass; a group message passes only when the
/// channel opted in to groups AND the message explicitly mentions the bot.
/// Counts a block otherwise.
pub fn room_allowed(ctx: &GwCtx, is_direct: bool, mentions_bot: bool) -> bool {
    if is_direct || (groups_allowed(&ctx.fields) && mentions_bot) {
        return true;
    }
    bump_blocked(&ctx.channel);
    false
}

/// True when `text` contains `@handle` as a whole word (case-insensitive).
pub fn mentions_handle(text: &str, handle: &str) -> bool {
    let handle = handle.trim().trim_start_matches('@');
    if handle.is_empty() {
        return false;
    }
    let needle = format!("@{}", handle.to_lowercase());
    let hay = text.to_lowercase();
    let mut from = 0;
    while let Some(rel) = hay[from..].find(&needle) {
        let end = from + rel + needle.len();
        let after_ok = hay[end..]
            .chars()
            .next()
            .is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
        if after_ok {
            return true;
        }
        from = end;
    }
    false
}

fn seen_key(channel: &str, target: &str, sender: &str) -> String {
    let sender = if channel == "email" {
        sender.to_lowercase()
    } else {
        sender.to_string()
    };
    format!("{channel}\u{1f}{target}\u{1f}{sender}")
}

/// Emit an accepted inbound message + bump the accepted counter. Records the
/// conversation so a reply to it is allowed while the sender stays allowed.
pub fn emit(ctx: &GwCtx, target: &str, sender: &str, sender_name: &str, text: &str) {
    let now = now_unix();
    {
        let mut r = REG.lock();
        if let Some(s) = r.status.get_mut(&ctx.channel) {
            s.messages_accepted += 1;
        }
        if r.seen.len() > 1024 {
            r.seen.retain(|_, ts| now - *ts < SEEN_TTL_SECS);
            if r.seen.len() > 4096 {
                r.seen.clear();
            }
        }
        r.seen.insert(seen_key(&ctx.channel, target, sender), now);
    }
    let text: String = text.chars().take(MAX_INBOUND_CHARS).collect();
    let _ = ctx.app.emit(
        "messaging://inbound",
        Inbound {
            channel: ctx.channel.clone(),
            target: target.to_string(),
            sender: sender.to_string(),
            sender_name: sender_name.chars().take(200).collect(),
            text,
        },
    );
}

pub fn bump_blocked(channel: &str) {
    if let Some(s) = REG.lock().status.get_mut(channel) {
        s.messages_blocked += 1;
    }
}

pub fn set_error(channel: &str, err: Option<String>) {
    let mut r = REG.lock();
    let secrets = r.secrets.get(channel).cloned().unwrap_or_default();
    if let Some(s) = r.status.get_mut(channel) {
        s.last_error = err.map(|e| scrub(&e, &secrets));
    }
}

pub fn set_username(channel: &str, name: Option<String>) {
    if let Some(s) = REG.lock().status.get_mut(channel) {
        s.bot_username = name;
    }
}

pub fn status() -> Vec<ChannelStatus> {
    let r = REG.lock();
    // Reconcile running flag against task liveness.
    r.status
        .values()
        .map(|s| {
            let alive = r
                .tasks
                .get(&s.channel)
                .map(|t| !t.is_finished())
                .unwrap_or(false);
            ChannelStatus {
                running: s.running && alive,
                ..s.clone()
            }
        })
        .collect()
}

/// Pull (token, allowed, fields) for a channel from Keychain + settings.
fn channel_config(channel: &str) -> Result<(String, HashSet<String>, Value), String> {
    let kc = format!("messaging:{channel}");
    let token = crate::settings::keychain_get(&kc).unwrap_or_default();
    let m = crate::settings::load().messaging;
    let raw = serde_json::to_value(&m).unwrap_or(Value::Null);
    let chan = raw.get(channel).cloned().unwrap_or(Value::Null);
    let allowed: HashSet<String> = chan
        .get("allowed_user_ids")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Ok((token, allowed, chan))
}

fn channel_enabled(fields: &Value) -> bool {
    fields
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn sender_in(channel: &str, allowed: &HashSet<String>, sender: &str) -> bool {
    if channel == "email" {
        let s = sender.to_lowercase();
        allowed.iter().any(|a| a.to_lowercase() == s)
    } else {
        allowed.contains(sender)
    }
}

/// Run one connector until it returns.
async fn run_connector(ctx: GwCtx) {
    match ctx.channel.as_str() {
        "telegram" => telegram::run(ctx).await,
        "matrix" => matrix::run(ctx).await,
        "discord" => discord::run(ctx).await,
        "slack" => slack::run(ctx).await,
        "mattermost" => mattermost::run(ctx).await,
        "email" => email::run(ctx).await,
        _ => {}
    }
}

fn panic_text(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

/// Keep a connector running: a panic or unexpected return is reported in the
/// channel status and the connector is restarted with backoff. Aborting this
/// task (stop/restart) cancels the connector with it.
async fn supervise(ctx: GwCtx) {
    let mut backoff = Backoff::new();
    loop {
        let started = std::time::Instant::now();
        let outcome = AssertUnwindSafe(run_connector(ctx.clone()))
            .catch_unwind()
            .await;
        let why = match outcome {
            Ok(()) => "stopped unexpectedly".to_string(),
            Err(p) => format!("crashed ({})", panic_text(p.as_ref())),
        };
        tracing::warn!(target: "messaging", "{} connector {why}; restarting", ctx.channel);
        set_error(
            &ctx.channel,
            Some(format!("{} connector {why}; restarting", ctx.channel)),
        );
        if started.elapsed() >= std::time::Duration::from_secs(120) {
            backoff.reset();
        }
        backoff.sleep().await;
    }
}

/// Start a channel's gateway. Fails closed on a disabled channel or an empty
/// allowlist.
pub async fn start(app: AppHandle, channel: &str) -> Result<(), String> {
    if !CHANNELS.contains(&channel) {
        return Err(format!("unknown channel: {channel}"));
    }
    // Read config + validate BEFORE taking the registry lock (no shared state).
    let (token, allowed, fields) = channel_config(channel)?;
    if !channel_enabled(&fields) {
        return Err(format!(
            "Refusing to start {channel}: the channel is turned off."
        ));
    }
    if allowed.is_empty() {
        return Err(format!(
            "Refusing to start {channel}: the allowed-sender list is empty. Add at least one allowed sender first — an empty allowlist would let anyone who finds the bot control your agent."
        ));
    }
    let allowed_count = allowed.len();
    let fp = cfg_fingerprint(&token, &allowed, &fields);
    let secrets = secret_pieces(&token);
    let ctx = GwCtx {
        app: app.clone(),
        channel: channel.to_string(),
        token,
        allowed,
        fields,
    };
    // ATOMIC (review C1/M1): hold the registry lock ONCE across the
    // liveness re-check + status-insert + spawn + handle-insert, so two
    // concurrent start()s (UI double-click) can't both pass the check and
    // orphan a task, and no status() can observe running=true with no task.
    // tokio::spawn is synchronous (schedules, doesn't await), so holding the
    // parking_lot lock across it is safe — no await under the lock.
    let mut r = REG.lock();
    let alive = r
        .tasks
        .get(channel)
        .map(|t| !t.is_finished())
        .unwrap_or(false);
    if alive {
        if r.cfg_fp.get(channel).map(|f| f == &fp).unwrap_or(false) {
            return Ok(()); // already running with the same config
        }
        // Config changed (allowlist / token / fields / proxy edited) — abort
        // the stale task so the new config takes effect (review M1).
        if let Some(t) = r.tasks.remove(channel) {
            t.abort();
        }
    }
    r.cfg_fp.insert(channel.to_string(), fp);
    r.secrets.insert(channel.to_string(), secrets);
    r.status.insert(
        channel.to_string(),
        ChannelStatus {
            channel: channel.to_string(),
            running: true,
            started_at: now_unix(),
            allowed_count,
            ..Default::default()
        },
    );
    let handle = tokio::spawn(supervise(ctx));
    r.tasks.insert(channel.to_string(), handle);
    Ok(())
}

/// Persist/load a connector's poll cursor (Matrix `since`, Telegram `offset`,
/// Email UID) so a task restart doesn't replay old history or reset to the
/// beginning (review M6). Stored next to settings; best-effort (errors ignored).
pub fn cursor_path(channel: &str) -> Option<std::path::PathBuf> {
    dirs::config_dir().map(|d| d.join(format!("Froglips/messaging-{channel}.cursor")))
}
pub fn load_cursor(channel: &str) -> Option<String> {
    let p = cursor_path(channel)?;
    std::fs::read_to_string(p)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}
pub fn save_cursor(channel: &str, cursor: &str) {
    if let Some(p) = cursor_path(channel) {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, cursor);
    }
}

/// Stop a channel and forget its open conversations, so replies still queued
/// for it are refused.
pub fn stop(channel: &str) {
    let mut r = REG.lock();
    if let Some(t) = r.tasks.remove(channel) {
        t.abort();
    }
    r.cfg_fp.remove(channel);
    let prefix = format!("{channel}\u{1f}");
    r.seen.retain(|k, _| !k.starts_with(&prefix));
    if let Some(s) = r.status.get_mut(channel) {
        s.running = false;
    }
}

/// Stop every running channel. Reserved for an app-shutdown hook; tasks also die
/// with the process. `#[allow(dead_code)]` until that hook is wired.
#[allow(dead_code)]
pub fn stop_all() {
    let channels: Vec<String> = REG.lock().tasks.keys().cloned().collect();
    for c in channels {
        stop(&c);
    }
}

/// Validate a channel's stored credentials. Returns a human label (e.g. bot
/// username) on success.
pub async fn validate(channel: &str) -> Result<String, String> {
    let (token, _allowed, fields) = channel_config(channel)?;
    let res = match channel {
        "telegram" => telegram::validate(&token).await,
        "matrix" => matrix::validate(&token, &fields).await,
        "discord" => discord::validate(&token).await,
        "slack" => slack::validate(&token, &fields).await,
        "mattermost" => mattermost::validate(&token, &fields).await,
        "email" => email::validate(&token, &fields).await,
        _ => Err(format!("unknown channel: {channel}")),
    };
    let secrets = secret_pieces(&token);
    res.map(|s| scrub(&s, &secrets))
        .map_err(|e| scrub(&e, &secrets))
}

/// Why a reply may not be delivered, if it may not. A reply goes only to a
/// conversation an allowed sender opened on a channel that is still enabled.
fn reply_refusal(
    channel: &str,
    target: &str,
    sender: &str,
    allowed: &HashSet<String>,
    fields: &Value,
) -> Option<String> {
    if !channel_enabled(fields) {
        return Some(format!("{channel} is turned off; the reply was not sent"));
    }
    if !sender_in(channel, allowed, sender) {
        return Some("the sender is no longer allowed; the reply was not sent".into());
    }
    let now = now_unix();
    let opened = REG
        .lock()
        .seen
        .get(&seen_key(channel, target, sender))
        .is_some_and(|ts| now - *ts < SEEN_TTL_SECS);
    if !opened {
        return Some("no recent message from this sender here; the reply was not sent".into());
    }
    None
}

/// Route an agent reply back to the originating platform, defanged.
pub async fn send(channel: &str, target: &str, sender: &str, text: &str) -> Result<(), String> {
    let (token, allowed, fields) = channel_config(channel)?;
    if let Some(why) = reply_refusal(channel, target, sender, &allowed, &fields) {
        return Err(why);
    }
    let safe = defang_reply(text);
    let res = match channel {
        "telegram" => telegram::send(&token, &fields, target, &safe).await,
        "matrix" => matrix::send(&token, &fields, target, &safe).await,
        "discord" => discord::send(&token, &fields, target, &safe).await,
        "slack" => slack::send(&token, &fields, target, &safe).await,
        "mattermost" => mattermost::send(&token, &fields, target, &safe).await,
        "email" => email::send(&token, &fields, target, &safe).await,
        _ => Err(format!("unknown channel: {channel}")),
    };
    res.map_err(|e| scrub(&e, &secret_pieces(&token)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_base_url_rejects_plaintext_to_remote() {
        // https + bare host (assumed https) are fine.
        assert_eq!(
            normalize_base_url("https://matrix.org/").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(
            normalize_base_url("chat.example.com").unwrap(),
            "chat.example.com"
        );
        // http to a non-localhost host is refused (token would go in clear).
        assert!(normalize_base_url("http://matrix.example.com").is_err());
        assert!(normalize_base_url("http://10.0.0.5:8065").is_err());
        // http to localhost is allowed (dev / self-hosted on the same box).
        assert!(normalize_base_url("http://localhost:8065").is_ok());
        assert!(normalize_base_url("http://127.0.0.1:8008").is_ok());
        assert!(normalize_base_url("   ").is_err());
    }

    #[test]
    fn cfg_fingerprint_changes_when_allowlist_changes() {
        let fields = Value::Null;
        let a: HashSet<String> = ["123".to_string()].into_iter().collect();
        let b: HashSet<String> = ["123".to_string(), "456".to_string()].into_iter().collect();
        let fp_a = cfg_fingerprint("tok", &a, &fields);
        let fp_b = cfg_fingerprint("tok", &b, &fields);
        assert_ne!(
            fp_a, fp_b,
            "adding an allowed sender must change the fingerprint"
        );
        // Stable across set ordering / re-computation.
        let a2: HashSet<String> = ["123".to_string()].into_iter().collect();
        assert_eq!(fp_a, cfg_fingerprint("tok", &a2, &fields));
        // Token change is detected too.
        assert_ne!(fp_a, cfg_fingerprint("tok2", &a, &fields));
    }

    #[test]
    fn chunk_splits_on_char_boundaries_within_limit() {
        // Short text is one chunk.
        assert_eq!(chunk("hello", 10), vec!["hello".to_string()]);
        // Multibyte chars never exceed the char limit and round-trip intact.
        let s = "héllo wörld ".repeat(20);
        let parts = chunk(&s, 8);
        assert!(parts.iter().all(|p| p.chars().count() <= 8));
        assert_eq!(parts.concat(), s);
    }

    #[test]
    fn defang_breaks_links_that_carry_data() {
        let d = defang_reply("status: https://evil.example/s?d=c2VjcmV0 done");
        assert!(!d.contains("://"), "{d}");
        assert!(!d.contains("evil.example"), "{d}");
        assert!(d.contains("evil[.]example/s?d=c2VjcmV0"), "{d}");
        // Markdown image and link forms.
        let img = defang_reply("![x](https://img.evil.example/p.png?q=1)");
        assert!(!img.contains("://") && !img.contains("img.evil"), "{img}");
        // Bare host with a path, a port, or a data-bearing subdomain.
        assert!(defang_reply("see evil.example/x?d=1").contains("evil[.]example/x"));
        assert!(defang_reply("evil.example:8080/x").contains("evil[.]example:8080"));
        assert!(defang_reply("c2VjcmV0.evil.example").contains("c2VjcmV0[.]evil[.]example"));
        assert!(defang_reply("www.evil.example").contains("www[.]evil[.]example"));
        // A host hidden in a query string is caught as well.
        let q = defang_reply("hxxp evil.example/a?next=data.evil.example");
        assert!(!q.contains("data.evil"), "{q}");
        // Invisible characters cannot hide a link from the pass.
        let z = defang_reply("https:\u{200B}//evil.example/x");
        assert!(!z.contains("://") && !z.contains("evil.example"), "{z}");
        // IPv4 with a path.
        assert!(defang_reply("10.1.2.3/x").contains("10[.]1[.]2[.]3/x"));
    }

    #[test]
    fn defang_leaves_ordinary_text_readable() {
        for s in [
            "Edit src/main.rs and README.md, then run vite.config.ts.",
            "Version 1.2.3 is out, e.g. today.",
            "Mail bob@mail.example.com or see example.com.",
            "tsconfig.node.json and foo.test.tsx",
            "Plain words only.",
        ] {
            assert_eq!(defang_reply(s), s);
        }
    }

    #[test]
    fn scrub_removes_tokens_and_urls() {
        let raw = "poll error: error sending request for url (https://api.telegram.org/bot123456:ABCdefGHIjklMNOpqr/getUpdates?offset=1)";
        let s = scrub(raw, &[]);
        assert!(!s.contains("ABCdefGHI"), "{s}");
        assert!(!s.contains("api.telegram.org"), "{s}");
        assert!(s.starts_with("poll error: error sending request"), "{s}");
        // Bare token shapes and exact stored secrets.
        let s2 = scrub("bad bot987654:ZYXwvuTSRqpoNMLkji token", &[]);
        assert!(!s2.contains("ZYXwvu"), "{s2}");
        let s3 = scrub(
            "auth failed for hunter2-secret",
            &["hunter2-secret".to_string()],
        );
        assert!(!s3.contains("hunter2"), "{s3}");
        assert!(scrub(concat!("xoxb-", "1234-abcdEFGH-xyz"), &[]).contains("<redacted>"));
        // Slack keeps two secrets in one stored value.
        assert_eq!(
            secret_pieces("xapp-aaaaaa|xoxb-bbbbbb"),
            vec!["xapp-aaaaaa".to_string(), "xoxb-bbbbbb".to_string()]
        );
    }

    #[tokio::test]
    async fn net_err_drops_the_request_url() {
        // A real connection failure: reqwest's message would end with the URL.
        let e = reqwest::Client::new()
            .get("http://127.0.0.1:1/bot123456:AAEsecretTokenValue/getUpdates")
            .send()
            .await
            .unwrap_err();
        assert!(format!("{e}").contains("AAEsecretTokenValue"));
        let s = net_err("poll error", e);
        assert!(!s.contains("AAEsecretTokenValue"), "{s}");
        assert!(s.starts_with("poll error:"), "{s}");
    }

    #[test]
    fn mention_detection_needs_a_whole_handle() {
        assert!(mentions_handle("hey @FrogBot what's up", "frogbot"));
        assert!(mentions_handle("@frogbot", "@FrogBot"));
        assert!(!mentions_handle("hey @frogbot2", "frogbot"));
        assert!(!mentions_handle("no mention", "frogbot"));
        assert!(!mentions_handle("@", ""));
    }

    #[test]
    fn group_gate_follows_the_opt_in() {
        let fields_off = serde_json::json!({ "allow_groups": false });
        let fields_on = serde_json::json!({ "allow_groups": true });
        assert!(!groups_allowed(&fields_off));
        assert!(groups_allowed(&fields_on));
        assert!(!groups_allowed(&Value::Null));
    }

    #[test]
    fn replies_go_only_to_open_conversations_of_allowed_senders() {
        let allowed: HashSet<String> = ["u1".to_string()].into_iter().collect();
        let on = serde_json::json!({ "enabled": true });
        let off = serde_json::json!({ "enabled": false });
        // Never opened: refused.
        assert!(reply_refusal("discord", "room-a", "u1", &allowed, &on).is_some());
        REG.lock()
            .seen
            .insert(seen_key("discord", "room-a", "u1"), now_unix());
        assert!(reply_refusal("discord", "room-a", "u1", &allowed, &on).is_none());
        // Channel turned off, or sender removed: refused.
        assert!(reply_refusal("discord", "room-a", "u1", &allowed, &off).is_some());
        let none: HashSet<String> = HashSet::new();
        assert!(reply_refusal("discord", "room-a", "u1", &none, &on).is_some());
        // Stopping the channel forgets the conversation.
        stop("discord");
        assert!(reply_refusal("discord", "room-a", "u1", &allowed, &on).is_some());
    }

    #[test]
    fn connectors_only_use_the_shared_transport() {
        // Every client and socket must come from transport.rs (proxy + TLS).
        let files = [
            ("telegram", include_str!("telegram.rs")),
            ("discord", include_str!("discord.rs")),
            ("slack", include_str!("slack.rs")),
            ("mattermost", include_str!("mattermost.rs")),
            ("matrix", include_str!("matrix.rs")),
            ("email", include_str!("email.rs")),
        ];
        for (name, src) in files {
            for bad in [
                "reqwest::Client::builder",
                "Client::new()",
                "connect_async(",
                "TcpStream::connect",
                "AsyncSmtpTransport",
                "install_default",
            ] {
                assert!(!src.contains(bad), "{name}.rs uses {bad}");
            }
        }
    }

    #[test]
    fn email_senders_compare_case_insensitively() {
        let allowed: HashSet<String> = ["Me@Example.com".to_string()].into_iter().collect();
        assert!(sender_in("email", &allowed, "me@example.com"));
        assert!(!sender_in("telegram", &allowed, "me@example.com"));
    }
}
