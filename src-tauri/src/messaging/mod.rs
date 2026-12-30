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
//! per-sender rate limit before anything is emitted, and `room_passes()`,
//! which admits direct messages only unless the channel opted in to groups
//! (and then only when the bot is mentioned). The gateway refuses to start a
//! channel with an empty allowlist (fail closed). A reply names the accepted
//! message it answers and is sent only to that message's conversation, under
//! the rules for that message's kind (direct or group), with links defanged
//! and room-wide mentions broken (Discord, Slack and Matrix replies mention
//! nobody at all).
//! Secrets (bot tokens / passwords) live in the Keychain (`messaging:<channel>`), never in
//! events or settings, and are scrubbed from every status and error string.

mod defang;
mod discord;
mod email;
mod mail_auth;
mod matrix;
mod mattermost;
mod slack;
mod telegram;
mod transport;

pub use defang::defang_reply;

use std::collections::{HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU64, Ordering};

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
/// How long an accepted message stays eligible for a reply.
const SEEN_TTL_SECS: i64 = 24 * 3600;
/// Most accepted messages kept answerable at once; the oldest go first.
const MAX_OPEN: usize = 4096;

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

#[derive(Default)]
struct Registry {
    status: HashMap<String, ChannelStatus>,
    tasks: HashMap<String, JoinHandle<()>>,
    rate: HashMap<String, (i64, u32)>, // key "channel:sender" -> (window_start, count)
    cfg_fp: HashMap<String, String>,   // channel -> config fingerprint (for hot-reload)
    /// channel -> secret strings to scrub from status text.
    secrets: HashMap<String, Vec<String>>,
    /// reply id -> the accepted message a reply with that id answers.
    open: HashMap<String, Opened>,
    /// channel -> the proxy its connections were opened under (`None` = direct).
    proxy_at: HashMap<String, Option<String>>,
    /// The app the channels were started for, to start them again after a
    /// proxy change.
    app: Option<AppHandle>,
}

static REG: Lazy<Mutex<Registry>> = Lazy::new(Default::default);

/// An accepted message a reply may answer.
#[derive(Clone, Debug)]
struct Opened {
    /// Its conversation: channel, target and sender ([`seen_key`]).
    conversation: String,
    /// When it arrived (unix seconds).
    at: i64,
    /// It came as a direct message. False for a group room, where everyone
    /// in the room reads the reply.
    direct: bool,
    /// For a mail: what the reply is threaded on.
    mail: Option<email::MailThread>,
}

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

/// The ports of this Mac that the chat and mail servers set up in `m` are
/// named on, by a loopback name or one of this Mac's own addresses. A mail
/// server saved without a port uses the standard one, which is not listed
/// ([`crate::listener::ports_named_on_this_mac`]).
fn local_server_ports(m: &crate::settings::MessagingConfig) -> Vec<u16> {
    let mut urls: Vec<String> = [&m.matrix.homeserver, &m.mattermost.server_url]
        .into_iter()
        .filter_map(|raw| normalize_base_url(raw).ok())
        .collect();
    let mail = [
        (&m.email.imap_host, m.email.imap_port),
        (&m.email.smtp_host, m.email.smtp_port),
    ];
    for (host, port) in mail {
        let host = host.trim();
        if host.is_empty() || port == 0 {
            continue;
        }
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        urls.push(format!("tcp://{host}:{port}"));
    }
    crate::listener::ports_named_on_this_mac(urls.iter().map(String::as_str))
}

/// Keep shell, code and AppleScript children away from the chat and mail
/// servers `m` names on this Mac, as from the app's model servers.
pub fn register_local_server_ports(m: &crate::settings::MessagingConfig) {
    crate::agent::shell::set_model_server_ports("messaging", &local_server_ports(m));
}

/// Validate and normalize a user-configured server base URL (Matrix
/// homeserver, Mattermost server), read with the URL parser the requests use.
/// A bare host counts as https. Only https, or plain http to this Mac, is
/// accepted, so the bearer token never travels unencrypted to another
/// machine (review M7); a user name, password, query or fragment is refused.
/// Returns the parsed address with no trailing '/'.
pub fn normalize_base_url(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("empty server url".into());
    }
    let lower = t.to_ascii_lowercase();
    // A value that names no scheme of its own is a host name.
    let names_scheme =
        lower.contains("://") || lower.starts_with("http:") || lower.starts_with("https:");
    let text = if names_scheme {
        t.to_string()
    } else {
        format!("https://{t}")
    };
    let url = url::Url::parse(&text).map_err(|e| format!("invalid server url: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "the server url must start with https:// (got {}://)",
            url.scheme()
        ));
    }
    let host = url.host_str().unwrap_or_default().to_string();
    if host.is_empty() {
        return Err("the server url has no host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("the server url must not contain a user name or password".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("the server url must not contain '?' or '#'".into());
    }
    if !crate::net::key_may_travel(&url) {
        return Err(format!(
            "refusing plaintext http:// to '{host}' — use https:// (http is only allowed to this Mac)"
        ));
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// Fingerprint a channel's effective config (token + allowlist + non-secret
/// fields + egress proxy) so `start()` can detect that a running channel's
/// settings changed and respawn it with the new config instead of no-oping
/// (review M1). The token is SHA-256'd, never retained in the clear. `proxy`
/// is the route the connections will use ([`crate::net::proxy_url`]).
fn cfg_fingerprint(
    token: &str,
    allowed: &HashSet<String>,
    fields: &Value,
    proxy: Option<&str>,
) -> String {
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
    h.update(proxy.unwrap_or_default().as_bytes());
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

// ── Secret scrubbing ────────────────────────────────────────────────────────

static SECRET_PATTERNS: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
    vec![
        (crate::fixed::fixed_regex!(r" for url \([^)]*\)"), ""),
        (
            crate::fixed::fixed_regex!(r"(?i)bot\d{3,}:[A-Za-z0-9_-]{10,}"),
            "bot<redacted>",
        ),
        (
            crate::fixed::fixed_regex!(r"xox[a-z]-[A-Za-z0-9-]{8,}"),
            "<redacted>",
        ),
        (
            crate::fixed::fixed_regex!(r"xapp-[A-Za-z0-9-]{8,}"),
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
/// A refused redirect says so, without the address it pointed to.
pub fn net_err(what: &str, e: reqwest::Error) -> String {
    if e.is_redirect() {
        return format!("{what}: {}", transport::REDIRECT_REFUSED);
    }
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
    /// False for a group room: its work stops when group answers are turned off.
    is_direct: bool,
    /// The id a reply to this message must name.
    reply_to: String,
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

/// Room rule. Direct messages pass; a group message passes only when the
/// channel opted in to groups AND the message explicitly mentions the bot.
pub fn room_passes(fields: &Value, is_direct: bool, mentions_bot: bool) -> bool {
    is_direct || (groups_allowed(fields) && mentions_bot)
}

/// Room gate: [`room_passes`], counting a block when it fails.
pub fn room_allowed(ctx: &GwCtx, is_direct: bool, mentions_bot: bool) -> bool {
    if room_passes(&ctx.fields, is_direct, mentions_bot) {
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

static REPLY_SEQ: AtomicU64 = AtomicU64::new(0);

/// A fresh id for one accepted message: unique in this process and not
/// guessable.
fn new_reply_id() -> String {
    use std::fmt::Write;
    let mut random = [0u8; 16];
    let _ = getrandom::getrandom(&mut random);
    let mut id = format!("{:x}-", REPLY_SEQ.fetch_add(1, Ordering::Relaxed));
    for b in random {
        let _ = write!(id, "{b:02x}");
    }
    id
}

/// Record an accepted message in `conversation` ([`seen_key`]) and return the
/// id a reply to it names. Each message keeps its own kind, so a reply is
/// held to the rules of the message it answers, whatever came later.
fn note_opened(r: &mut Registry, conversation: String, now: i64, is_direct: bool) -> String {
    if r.open.len() > 1024 {
        r.open.retain(|_, o| now - o.at < SEEN_TTL_SECS);
    }
    if r.open.len() >= MAX_OPEN {
        let mut by_age: Vec<(i64, String)> =
            r.open.iter().map(|(id, o)| (o.at, id.clone())).collect();
        by_age.sort_unstable();
        let extra = r.open.len() - MAX_OPEN * 3 / 4;
        for (_, id) in by_age.into_iter().take(extra) {
            r.open.remove(&id);
        }
    }
    let id = new_reply_id();
    r.open.insert(
        id.clone(),
        Opened {
            conversation,
            at: now,
            direct: is_direct,
            mail: None,
        },
    );
    id
}

/// Forget the group-room messages of `channel`, so replies still on their
/// way to a group room are refused.
fn forget_group_rooms(r: &mut Registry, channel: &str) {
    let prefix = format!("{channel}\u{1f}");
    r.open
        .retain(|_, o| o.direct || !o.conversation.starts_with(&prefix));
}

/// Record an accepted message and build its inbound event, which carries the
/// id a reply to it must name.
fn open_message(
    r: &mut Registry,
    channel: &str,
    target: &str,
    sender: &str,
    sender_name: &str,
    text: &str,
    is_direct: bool,
) -> Inbound {
    let reply_to = note_opened(r, seen_key(channel, target, sender), now_unix(), is_direct);
    Inbound {
        channel: channel.to_string(),
        target: target.to_string(),
        sender: sender.to_string(),
        sender_name: sender_name.chars().take(200).collect(),
        text: text.chars().take(MAX_INBOUND_CHARS).collect(),
        is_direct,
        reply_to,
    }
}

/// Emit an accepted inbound message + bump the accepted counter. Records the
/// message so a reply to it is allowed while the sender stays allowed, and,
/// for a group room (`is_direct` false), while group answers stay on.
pub fn emit(
    ctx: &GwCtx,
    target: &str,
    sender: &str,
    sender_name: &str,
    text: &str,
    is_direct: bool,
) {
    publish(ctx, |r| {
        open_message(
            r,
            &ctx.channel,
            target,
            sender,
            sender_name,
            text,
            is_direct,
        )
    });
}

/// [`emit`] for a mail. The reply is threaded on this mail, whatever else its
/// sender writes meanwhile.
fn emit_mail(ctx: &GwCtx, from: &str, name: &str, text: &str, thread: email::MailThread) {
    publish(ctx, |r| open_mail(r, from, name, text, thread));
}

fn open_mail(
    r: &mut Registry,
    from: &str,
    name: &str,
    text: &str,
    thread: email::MailThread,
) -> Inbound {
    let event = open_message(r, "email", from, from, name, text, true);
    if let Some(opened) = r.open.get_mut(&event.reply_to) {
        opened.mail = Some(thread);
    }
    event
}

fn publish(ctx: &GwCtx, open: impl FnOnce(&mut Registry) -> Inbound) {
    let event = {
        let mut r = REG.lock();
        if let Some(s) = r.status.get_mut(&ctx.channel) {
            s.messages_accepted += 1;
        }
        open(&mut r)
    };
    let _ = ctx.app.emit("messaging://inbound", event);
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
    let m = crate::settings::load_plain().messaging;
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
    let secrets = secret_pieces(&token);
    let fp_for = |proxy: Option<&str>| cfg_fingerprint(&token, &allowed, &fields, proxy);
    // ATOMIC (review C1/M1): hold the registry lock ONCE across the
    // liveness re-check + status-insert + spawn + handle-insert, so two
    // concurrent start()s (UI double-click) can't both pass the check and
    // orphan a task, and no status() can observe running=true with no task.
    // tokio::spawn is synchronous (schedules, doesn't await), so holding the
    // parking_lot lock across it is safe — no await under the lock.
    let mut r = REG.lock();
    r.app = Some(app.clone());
    if !groups_allowed(&fields) {
        forget_group_rooms(&mut r, channel);
    }
    install(&mut r, channel, fp_for, secrets, allowed_count, || {
        tokio::spawn(supervise(GwCtx {
            app: app.clone(),
            channel: channel.to_string(),
            token: token.clone(),
            allowed: allowed.clone(),
            fields: fields.clone(),
        }))
    });
    Ok(())
}

/// The part of [`start`] done under the registry lock: keep a live task whose
/// config is unchanged, otherwise replace it with a new one from `spawn`.
/// The proxy is read here, under the lock, so a proxy change that lands
/// after it finds this channel in the registry ([`after_proxy_change`]).
/// True when a task was spawned.
fn install(
    r: &mut Registry,
    channel: &str,
    fp_for: impl Fn(Option<&str>) -> String,
    secrets: Vec<String>,
    allowed_count: usize,
    spawn: impl FnOnce() -> JoinHandle<()>,
) -> bool {
    let proxy = crate::net::proxy_url();
    let fp = fp_for(proxy.as_deref());
    let alive = r
        .tasks
        .get(channel)
        .map(|t| !t.is_finished())
        .unwrap_or(false);
    if alive {
        if r.cfg_fp.get(channel).map(|f| f == &fp).unwrap_or(false) {
            return false; // already running with the same config
        }
        // Config changed (allowlist / token / fields / proxy edited) — abort
        // the stale task so the new config takes effect (review M1).
        if let Some(t) = r.tasks.remove(channel) {
            t.abort();
        }
    }
    r.cfg_fp.insert(channel.to_string(), fp);
    r.secrets.insert(channel.to_string(), secrets);
    r.proxy_at.insert(channel.to_string(), proxy);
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
    let handle = spawn();
    r.tasks.insert(channel.to_string(), handle);
    true
}

/// Restart every running channel whose connections were opened under another
/// route than the current one: the proxy was turned on, off or changed, or an
/// outbound hold started or ended. HTTP requests pick up a new proxy on their
/// own, but an open WebSocket, IMAP session or long poll keeps the route it
/// was dialed on, so those tasks are stopped now and started again through
/// [`start`]. A channel that cannot start again stays stopped, with the
/// reason in its status; it never keeps the old route. Call after every
/// change to the proxy setting or the hold.
pub fn after_proxy_change() {
    let now = crate::net::proxy_url();
    let (stale, app) = {
        let mut r = REG.lock();
        (take_channels_off_proxy(&mut r, &now), r.app.clone())
    };
    if stale.is_empty() {
        return;
    }
    let Some(app) = app else {
        for c in &stale {
            stop(c);
        }
        return;
    };
    tauri::async_runtime::spawn(restart_channels(stale, move |c| {
        let app = app.clone();
        async move { start(app, &c).await }
    }));
}

/// Stop the live tasks of channels opened under a route other than `now`, and
/// return their names. Their conversations stay open for the restart.
fn take_channels_off_proxy(r: &mut Registry, now: &Option<String>) -> Vec<String> {
    let stale: Vec<String> = r
        .tasks
        .iter()
        .filter(|(c, t)| !t.is_finished() && r.proxy_at.get(*c).unwrap_or(&None) != now)
        .map(|(c, _)| c.clone())
        .collect();
    for c in &stale {
        if let Some(t) = r.tasks.remove(c) {
            t.abort();
        }
        r.cfg_fp.remove(c);
        if let Some(s) = r.status.get_mut(c) {
            s.running = false;
        }
    }
    stale
}

/// Start each channel again with `start_one`; one that fails is stopped and
/// says why in its status.
async fn restart_channels<F, Fut>(channels: Vec<String>, start_one: F)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    for c in channels {
        if let Err(e) = start_one(c.clone()).await {
            stop(&c);
            set_error(
                &c,
                Some(format!(
                    "{c} stopped: the proxy setting changed and it could not start again: {e}"
                )),
            );
        }
    }
}

/// Persist/load a connector's poll cursor (Matrix `since`, Telegram `offset`,
/// Email UID) so a task restart doesn't replay old history or reset to the
/// beginning (review M6). Stored next to settings; best-effort (errors ignored).
pub fn load_cursor(channel: &str) -> Option<String> {
    load_state(channel, "cursor")
}
pub fn save_cursor(channel: &str, cursor: &str) {
    save_state(channel, "cursor", cursor)
}

/// A cursor saved with the account it belongs to. Another account's cursor is
/// ignored.
pub fn load_account_cursor(channel: &str, account: &str) -> Option<String> {
    let saved = load_cursor(channel)?;
    let (owner, cursor) = saved.split_once('\n')?;
    (owner == account).then(|| cursor.to_string())
}
pub fn save_account_cursor(channel: &str, account: &str, cursor: &str) {
    save_cursor(channel, &format!("{account}\n{cursor}"))
}

/// Largest connector state file read back.
const MAX_STATE_BYTES: u64 = 1024 * 1024;

/// A connector's state file `messaging-<channel>.<kind>`, beside settings.json
/// (same folder in production; relocated with FROGLIPS_SETTINGS_DIR and kept
/// out of the real profile in tests).
fn state_path(channel: &str, kind: &str) -> Option<std::path::PathBuf> {
    crate::settings::config_dir().map(|d| d.join(format!("messaging-{channel}.{kind}")))
}

/// The trimmed text of a state file; `None` when absent, empty or too large.
pub fn load_state(channel: &str, kind: &str) -> Option<String> {
    let p = state_path(channel, kind)?;
    let bytes = crate::util::read_capped(&p, MAX_STATE_BYTES).ok()?;
    String::from_utf8(bytes)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Replace a state file; best-effort (errors ignored).
pub fn save_state(channel: &str, kind: &str, text: &str) {
    if let Some(p) = state_path(channel, kind) {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, text);
    }
}

/// Stop a channel and forget its accepted messages, so replies still queued
/// for it are refused.
pub fn stop(channel: &str) {
    let mut r = REG.lock();
    if let Some(t) = r.tasks.remove(channel) {
        t.abort();
    }
    r.cfg_fp.remove(channel);
    r.proxy_at.remove(channel);
    let prefix = format!("{channel}\u{1f}");
    r.open.retain(|_, o| !o.conversation.starts_with(&prefix));
    if let Some(s) = r.status.get_mut(channel) {
        s.running = false;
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

/// One agent reply: where it goes and the accepted message it answers.
struct Reply<'a> {
    channel: &'a str,
    target: &'a str,
    /// The allowed sender whose message it answers.
    sender: &'a str,
    /// The id that message was emitted with.
    reply_to: &'a str,
    text: &'a str,
}

/// The accepted message a reply answers, or why it may not be sent. A reply
/// goes only to the conversation of a recent message from a sender who is
/// still allowed, on a channel that is still enabled, and in answer to a group
/// message only while the channel still answers in groups.
fn reply_check(
    reply: &Reply<'_>,
    allowed: &HashSet<String>,
    fields: &Value,
) -> Result<Opened, String> {
    let channel = reply.channel;
    if !channel_enabled(fields) {
        return Err(format!("{channel} is turned off; the reply was not sent"));
    }
    if !sender_in(channel, allowed, reply.sender) {
        return Err("the sender is no longer allowed; the reply was not sent".into());
    }
    let now = now_unix();
    let conversation = seen_key(channel, reply.target, reply.sender);
    let opened = REG
        .lock()
        .open
        .get(reply.reply_to)
        .filter(|o| o.conversation == conversation && now - o.at < SEEN_TTL_SECS)
        .cloned();
    let Some(opened) = opened else {
        return Err("no recent message from this sender here; the reply was not sent".into());
    };
    if !opened.direct && !groups_allowed(fields) {
        return Err(format!(
            "{channel} no longer answers in group chats; the reply was not sent"
        ));
    }
    Ok(opened)
}

/// Route an agent reply to the message `reply_to` back to the originating
/// platform, defanged.
pub async fn send(
    channel: &str,
    target: &str,
    sender: &str,
    reply_to: &str,
    text: &str,
) -> Result<(), String> {
    let (token, allowed, fields) = channel_config(channel)?;
    let reply = Reply {
        channel,
        target,
        sender,
        reply_to,
        text,
    };
    deliver(&reply, &token, &allowed, &fields).await
}

/// [`send`] once the channel's secret, allowlist and settings are read.
async fn deliver(
    reply: &Reply<'_>,
    token: &str,
    allowed: &HashSet<String>,
    fields: &Value,
) -> Result<(), String> {
    let opened = reply_check(reply, allowed, fields)?;
    let safe = defang_reply(reply.text);
    let target = reply.target;
    let res = match reply.channel {
        "telegram" => telegram::send(token, fields, target, &safe).await,
        // A Matrix room can gain members after a message in it was judged
        // direct, so a reply to a direct message checks the room again.
        "matrix" => {
            let private_with = opened.direct.then_some(reply.sender);
            matrix::send(token, fields, target, &safe, private_with).await
        }
        "discord" => discord::send(token, fields, target, &safe).await,
        "slack" => slack::send(token, fields, target, &safe).await,
        "mattermost" => mattermost::send(token, fields, target, &safe).await,
        "email" => {
            let thread = opened.mail.unwrap_or_default();
            email::send(token, fields, target, &safe, &thread).await
        }
        other => Err(format!("unknown channel: {other}")),
    };
    res.map_err(|e| scrub(&e, &secret_pieces(token)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Chat and mail servers set up on this Mac have their ports held back
    /// from the agent sandbox, whenever the settings are loaded or saved;
    /// servers elsewhere do not.
    #[test]
    fn the_ports_of_chat_and_mail_servers_on_this_mac_are_held_back() {
        let mut m = crate::settings::MessagingConfig::default();
        assert!(local_server_ports(&m).is_empty());
        m.matrix.homeserver = "http://localhost:8008".into();
        m.mattermost.server_url = "https://chat.example.com:8065".into();
        m.email.imap_host = "127.0.0.1".into();
        m.email.imap_port = 1143;
        m.email.smtp_host = "::1".into();
        // A server saved without a port, or on the standard port of its
        // service, closes no port: that port is the same on every host.
        assert_eq!(local_server_ports(&m), vec![8008, 1143]);
        m.email.smtp_port = 465;
        assert_eq!(local_server_ports(&m), vec![8008, 1143]);
        m.email.smtp_port = 1025;
        assert_eq!(local_server_ports(&m), vec![8008, 1143, 1025]);
        m.email.smtp_host = "smtp.example.com".into();
        m.email.imap_port = 993;
        m.mattermost.server_url = "http://127.0.0.1".into();
        assert_eq!(local_server_ports(&m), vec![8008]);
        m.matrix.homeserver = "https://localhost".into();
        m.mattermost.server_url = "https://127.0.0.1:443".into();
        assert!(local_server_ports(&m).is_empty());
        let settings = include_str!("../settings.rs");
        assert!(settings.contains("crate::messaging::register_local_server_ports(&s.messaging)"));
        let lib = include_str!("../lib.rs");
        assert!(lib.contains("messaging::register_local_server_ports(&persisted.messaging)"));
    }

    /// Every request that carries a token to a server the user set up, and
    /// every raw connection, checks first who takes it on this Mac.
    #[test]
    fn requests_with_a_sign_in_check_who_takes_them() {
        for (name, code) in module_sources() {
            if !matches!(name.as_str(), "matrix.rs" | "mattermost.rs") {
                continue;
            }
            let body = &code[..code.find("#[cfg(test)]").unwrap_or(code.len())];
            assert!(
                !body.contains("transport::http_client("),
                "{name} skips the check"
            );
        }
        let (_, transport) = module_sources()
            .into_iter()
            .find(|(n, _)| n == "transport.rs")
            .unwrap();
        let dial = &transport[transport.find("pub async fn dial(").unwrap()..];
        let check = dial
            .find("check_landing(host, port, route.addrs()).await?")
            .unwrap();
        assert!(check < dial.find("connect_route(").unwrap());
    }

    /// A reply to the message `id` of `sender` in `target`.
    pub(super) fn reply<'a>(
        channel: &'a str,
        target: &'a str,
        sender: &'a str,
        id: &'a str,
    ) -> Reply<'a> {
        Reply {
            channel,
            target,
            sender,
            reply_to: id,
            text: "the answer",
        }
    }

    /// [`reply_check`]'s refusal, if any.
    fn reply_refusal(
        channel: &str,
        target: &str,
        sender: &str,
        id: &str,
        allowed: &HashSet<String>,
        fields: &Value,
    ) -> Option<String> {
        reply_check(&reply(channel, target, sender, id), allowed, fields).err()
    }

    #[test]
    fn normalize_base_url_rejects_plaintext_to_remote() {
        // https + bare host (assumed https) are fine.
        assert_eq!(
            normalize_base_url("https://matrix.org/").unwrap(),
            "https://matrix.org"
        );
        assert_eq!(
            normalize_base_url("chat.example.com").unwrap(),
            "https://chat.example.com"
        );
        assert_eq!(
            normalize_base_url("chat.example.com:8065").unwrap(),
            "https://chat.example.com:8065"
        );
        assert_eq!(
            normalize_base_url("HTTPS://Chat.Example.com/team/").unwrap(),
            "https://chat.example.com/team"
        );
        // http to a non-localhost host is refused (token would go in clear).
        assert!(normalize_base_url("http://matrix.example.com").is_err());
        assert!(normalize_base_url("http://10.0.0.5:8065").is_err());
        // http to localhost is allowed (dev / self-hosted on the same box).
        assert!(normalize_base_url("http://localhost:8065").is_ok());
        assert!(normalize_base_url("http://127.0.0.1:8008").is_ok());
        assert!(normalize_base_url("http://[::1]:8008").is_ok());
        assert!(normalize_base_url("   ").is_err());
    }

    #[test]
    fn plaintext_spellings_that_reach_another_host_are_refused() {
        // Each reaches chat.example.org over plain http.
        for raw in [
            "http://localhost:1@chat.example.org",
            "http://localhost:@chat.example.org",
            "http://127.0.0.1:x@chat.example.org",
            "http:chat.example.org",
            "http:/chat.example.org",
            "http:\\\\chat.example.org",
            "HTTP:chat.example.org",
            "ht\ttp://chat.example.org",
            "http://localhost.chat.example.org",
        ] {
            let got = normalize_base_url(raw);
            assert!(got.is_err(), "{raw:?} -> {got:?}");
        }
        // A sign-in part, query or fragment is refused even over https.
        for raw in [
            "https://user@chat.example.org",
            "https://chat.example.org/?x=1",
            "https://chat.example.org/#x",
            "ws://localhost:8065",
        ] {
            assert!(normalize_base_url(raw).is_err(), "{raw}");
        }
        // The address returned is what the parser reads, so its host is checked.
        assert_eq!(
            normalize_base_url("http:localhost:8065").unwrap(),
            "http://localhost:8065"
        );
    }

    #[test]
    fn cfg_fingerprint_changes_when_allowlist_changes() {
        let fields = Value::Null;
        let a: HashSet<String> = ["123".to_string()].into_iter().collect();
        let b: HashSet<String> = ["123".to_string(), "456".to_string()].into_iter().collect();
        let fp_a = cfg_fingerprint("tok", &a, &fields, None);
        let fp_b = cfg_fingerprint("tok", &b, &fields, None);
        assert_ne!(
            fp_a, fp_b,
            "adding an allowed sender must change the fingerprint"
        );
        // Stable across set ordering / re-computation.
        let a2: HashSet<String> = ["123".to_string()].into_iter().collect();
        assert_eq!(fp_a, cfg_fingerprint("tok", &a2, &fields, None));
        // Token change is detected too.
        assert_ne!(fp_a, cfg_fingerprint("tok2", &a, &fields, None));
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
        // Direct always passes; a group room needs the opt-in and a mention.
        assert!(room_passes(&fields_off, true, false));
        assert!(!room_passes(&fields_off, false, true));
        assert!(!room_passes(&fields_on, false, false));
        assert!(room_passes(&fields_on, false, true));
    }

    #[test]
    fn replies_go_only_to_open_conversations_of_allowed_senders() {
        let allowed: HashSet<String> = ["u1".to_string(), "u2".to_string()].into_iter().collect();
        let on = serde_json::json!({ "enabled": true });
        let off = serde_json::json!({ "enabled": false });
        // Never opened: refused.
        assert!(reply_refusal("discord", "room-a", "u1", "made-up", &allowed, &on).is_some());
        let id = note_opened(
            &mut REG.lock(),
            seen_key("discord", "room-a", "u1"),
            now_unix(),
            true,
        );
        assert!(reply_refusal("discord", "room-a", "u1", &id, &allowed, &on).is_none());
        // The id answers only its own conversation.
        assert!(reply_refusal("discord", "room-b", "u1", &id, &allowed, &on).is_some());
        assert!(reply_refusal("discord", "room-a", "u2", &id, &allowed, &on).is_some());
        assert!(reply_refusal("slack", "room-a", "u1", &id, &allowed, &on).is_some());
        // Channel turned off, or sender removed: refused.
        assert!(reply_refusal("discord", "room-a", "u1", &id, &allowed, &off).is_some());
        let none: HashSet<String> = HashSet::new();
        assert!(reply_refusal("discord", "room-a", "u1", &id, &none, &on).is_some());
        // Stopping the channel forgets the message.
        stop("discord");
        assert!(reply_refusal("discord", "room-a", "u1", &id, &allowed, &on).is_some());
    }

    #[test]
    fn group_rooms_get_no_reply_once_group_answers_are_off() {
        let allowed: HashSet<String> = ["u1".to_string()].into_iter().collect();
        let groups = serde_json::json!({ "enabled": true, "allow_groups": true });
        let direct_only = serde_json::json!({ "enabled": true });
        let ch = "test-groups-off";
        let (group, dm, later) = {
            let mut r = REG.lock();
            let now = now_unix();
            let group = note_opened(&mut r, seen_key(ch, "room", "u1"), now, false);
            let dm = note_opened(&mut r, seen_key(ch, "dm", "u1"), now, true);
            // A direct message later in the same room does not make the
            // group message private.
            let later = note_opened(&mut r, seen_key(ch, "room", "u1"), now, true);
            (group, dm, later)
        };
        assert!(reply_refusal(ch, "room", "u1", &group, &allowed, &groups).is_none());
        let why = reply_refusal(ch, "room", "u1", &group, &allowed, &direct_only).unwrap();
        assert!(why.contains("group"), "{why}");
        assert!(reply_refusal(ch, "dm", "u1", &dm, &allowed, &direct_only).is_none());
        // Starting with groups off forgets the group messages, so turning
        // groups back on does not revive replies already refused.
        forget_group_rooms(&mut REG.lock(), ch);
        assert!(reply_refusal(ch, "room", "u1", &group, &allowed, &groups).is_some());
        assert!(reply_refusal(ch, "dm", "u1", &dm, &allowed, &groups).is_none());
        assert!(reply_refusal(ch, "room", "u1", &later, &allowed, &groups).is_none());
        stop(ch);
    }

    #[test]
    fn each_reply_follows_the_kind_of_the_message_it_answers() {
        let allowed: HashSet<String> = ["u1".to_string()].into_iter().collect();
        let groups = serde_json::json!({ "enabled": true, "allow_groups": true });
        let ch = "test-reply-kind";
        // A direct message, then a group one in the same room from the same
        // sender: the reply to the first is still a reply to a direct message.
        let (first, second) = {
            let mut r = REG.lock();
            let now = now_unix();
            let first = note_opened(&mut r, seen_key(ch, "room", "u1"), now, true);
            let second = note_opened(&mut r, seen_key(ch, "room", "u1"), now, false);
            (first, second)
        };
        assert_ne!(first, second);
        let check = |id: &str| reply_check(&reply(ch, "room", "u1", id), &allowed, &groups);
        assert!(check(&first).unwrap().direct);
        assert!(!check(&second).unwrap().direct);
        assert!(check("other").is_err());
        stop(ch);
    }

    #[test]
    fn every_inbound_message_names_the_record_its_reply_must_match() {
        let mut r = Registry::default();
        let dm = open_message(&mut r, "slack", "D1", "U1", "Ann", "hi", true);
        let room = open_message(&mut r, "slack", "C1", "U1", "Ann", "hi", false);
        assert_ne!(dm.reply_to, room.reply_to);
        let opened = &r.open[&dm.reply_to];
        assert_eq!(opened.conversation, seen_key("slack", "D1", "U1"));
        assert!(opened.direct);
        assert!(!r.open[&room.reply_to].direct);
        // The frontend reads it as `replyTo`.
        let v = serde_json::to_value(&dm).unwrap();
        assert_eq!(v["replyTo"], serde_json::json!(dm.reply_to));
        assert_eq!(v["isDirect"], serde_json::json!(true));
        // Ids are not a counter alone.
        assert!(dm.reply_to.len() > 32, "{}", dm.reply_to);
    }

    #[test]
    fn two_mails_from_one_sender_are_each_answered_on_their_own_thread() {
        let mut r = Registry::default();
        let mut mail = |id: &str, subject: &str| {
            let thread = email::MailThread {
                message_id: Some(id.into()),
                subject: subject.into(),
            };
            open_mail(&mut r, "me@example.com", "Me", "hi", thread).reply_to
        };
        let first = mail("1@example.com", "Report");
        let second = mail("2@example.com", "Lunch");
        let thread = |id: &str| r.open[id].mail.clone().unwrap();
        assert_eq!(thread(&first).message_id.as_deref(), Some("1@example.com"));
        assert_eq!(thread(&first).subject, "Report");
        assert_eq!(thread(&second).subject, "Lunch");
    }

    #[test]
    fn the_oldest_messages_are_forgotten_first() {
        let mut r = Registry::default();
        let now = now_unix();
        let first = note_opened(&mut r, seen_key("slack", "D1", "U1"), now - 10, true);
        let mut last = String::new();
        for _ in 0..MAX_OPEN {
            last = note_opened(&mut r, seen_key("slack", "D1", "U1"), now, true);
        }
        assert!(r.open.len() <= MAX_OPEN);
        assert!(!r.open.contains_key(&first));
        assert!(r.open.contains_key(&last));
        // Messages older than a day are gone too.
        let mut r = Registry::default();
        let stale = note_opened(
            &mut r,
            seen_key("slack", "D1", "U1"),
            now - SEEN_TTL_SECS,
            true,
        );
        for _ in 0..1100 {
            note_opened(&mut r, seen_key("slack", "D1", "U1"), now, true);
        }
        assert!(!r.open.contains_key(&stale));
    }

    /// Every source file of this module, by name, without its test code and
    /// comment lines.
    fn module_sources() -> Vec<(String, String)> {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/messaging");
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            assert!(
                path.extension().is_some_and(|e| e == "rs"),
                "{} is not a single source file; scan it too",
                path.display()
            );
            let text = std::fs::read_to_string(&path).unwrap();
            let code = match text.find("#[cfg(test)]\nmod tests {") {
                Some(at) => &text[..at],
                None => &text[..],
            };
            let code: Vec<&str> = code
                .lines()
                .filter(|l| !l.trim_start().starts_with("//"))
                .collect();
            let code = code.join("\n");
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            out.push((name, code));
        }
        out.sort();
        out
    }

    /// Ways to get an HTTP client or a socket other than transport.rs, whose
    /// clients refuse every redirect and go through the app's proxy.
    const OWN_CLIENTS: &[&str] = &[
        "Client::builder",
        "Client::new",
        "Client::default",
        "ClientBuilder",
        "reqwest::get(",
        "reqwest::blocking",
        "reqwest013",
        "client_builder",
        "SharedClient",
        "pinned_client",
        "connect_async",
        "client_async",
        "TcpStream::connect",
        "TcpSocket",
        "connect_tcp",
        "AsyncSmtpTransport",
        "install_default",
        "ureq::",
        "isahc::",
        "attohttpc::",
        "hyper::",
    ];

    #[test]
    fn connectors_only_use_the_shared_transport() {
        let sources = module_sources();
        for name in ["telegram.rs", "matrix.rs", "email.rs", "transport.rs"] {
            assert!(sources.iter().any(|(n, _)| n == name), "{name} not scanned");
        }
        for (name, code) in &sources {
            // The exact calls a file may make: the process-wide TLS provider,
            // and an IMAP session over a stream from transport::dial.
            let allowed: &[&str] = match name.as_str() {
                "transport.rs" => continue,
                "mod.rs" => &["default_provider().install_default()"],
                "email.rs" => &["async_imap::Client::new(tls)"],
                _ => &[],
            };
            let mut code = code.clone();
            for call in allowed {
                assert!(code.contains(call), "{name} no longer needs {call:?}");
                code = code.replace(call, "");
            }
            for bad in OWN_CLIENTS {
                assert!(!code.contains(bad), "{name} uses {bad}");
            }
        }
        // transport.rs builds HTTP clients in one place, which refuses redirects.
        let (_, transport) = sources.iter().find(|(n, _)| n == "transport.rs").unwrap();
        assert_eq!(transport.matches("client_builder").count(), 1);
        let build = &transport[transport.find("client_builder()").unwrap()..];
        let build = &build[..build.find(".build()").unwrap()];
        assert!(build.contains(".redirect(refuse_redirects())"), "{build}");
        for bad in [
            "Client::builder",
            "Client::new",
            "ClientBuilder",
            "SharedClient",
            "pinned_client",
        ] {
            assert!(!transport.contains(bad), "transport.rs uses {bad}");
        }
    }

    #[test]
    fn the_transport_guard_sees_other_ways_to_build_a_client() {
        for line in [
            "let c = crate::net::client_builder().build()?;",
            "let c = reqwest::ClientBuilder::new().build()?;",
            "let r = reqwest::get(url).await?;",
            "static C: crate::net::SharedClient = crate::net::SharedClient::new(|b| b);",
            "let c = crate::net::pinned_client(host, &route, t)?;",
            "use reqwest::Client; let c = Client::builder().build()?;",
            "let c = reqwest::Client::default();",
            "let s = crate::net::connect_tcp(host, port, reach).await?;",
        ] {
            assert!(OWN_CLIENTS.iter().any(|b| line.contains(b)), "{line}");
        }
        assert!(!OWN_CLIENTS
            .iter()
            .any(|b| "let c = super::transport::http_client(30)?;".contains(b)));
    }

    #[test]
    fn connectors_read_response_bodies_only_within_a_cap() {
        // Bodies go through transport::CappedBody; reqwest's own readers
        // buffer whatever the server sends.
        for (name, code) in module_sources() {
            for bad in [
                ".json::<",
                ".json().await",
                ".text().await",
                ".bytes().await",
                ".bytes_stream(",
                ".chunk().await",
            ] {
                assert!(!code.contains(bad), "{name} reads a body with {bad}");
            }
        }
    }

    /// A task that runs until aborted; the receiver resolves when it is dropped.
    fn parked() -> (
        impl FnOnce() -> JoinHandle<()>,
        tokio::sync::oneshot::Receiver<()>,
    ) {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let spawn = move || {
            tokio::spawn(async move {
                let _tx = tx;
                std::future::pending::<()>().await;
            })
        };
        (spawn, rx)
    }

    fn fp(proxy: Option<&str>) -> String {
        let allowed: HashSet<String> = ["u1".to_string()].into_iter().collect();
        cfg_fingerprint("tok", &allowed, &Value::Null, proxy)
    }

    const TOR: &str = "socks5h://127.0.0.1:9050";

    #[tokio::test]
    async fn a_proxy_change_stops_channels_dialed_on_the_old_route() {
        let mut r = Registry::default();
        crate::net::set_proxy(None);
        let (spawn_direct, direct_gone) = parked();
        assert!(install(&mut r, "discord", fp, vec![], 1, spawn_direct));
        let id = note_opened(&mut r, seen_key("discord", "room", "u1"), now_unix(), true);

        // Turning the proxy on: the open connection must not stay direct.
        crate::net::set_proxy(Some(TOR.into()));
        let (spawn_tor, mut tor_gone) = parked();
        assert!(install(&mut r, "slack", fp, vec![], 1, spawn_tor));
        let now = crate::net::proxy_url();
        assert_eq!(take_channels_off_proxy(&mut r, &now), vec!["discord"]);
        assert!(direct_gone.await.is_err(), "the direct task was aborted");
        assert!(!r.tasks.contains_key("discord"));
        assert!(!r.cfg_fp.contains_key("discord"));
        assert!(!r.status["discord"].running);
        // Its conversations stay open so replies still reach them after the restart.
        assert!(r.open.contains_key(&id));
        // The channel opened through the proxy keeps running.
        assert!(tor_gone
            .try_recv()
            .is_err_and(|e| e == tokio::sync::oneshot::error::TryRecvError::Empty));
        assert!(r.status["slack"].running);

        // A hold sends everything to a dead proxy, so open sockets go too;
        // ending it restarts what was dialed during the hold.
        crate::net::hold_outbound("test hold");
        let held = crate::net::proxy_url();
        assert_eq!(take_channels_off_proxy(&mut r, &held), vec!["slack"]);
        assert!(tor_gone.await.is_err());
        let (spawn_held, held_gone) = parked();
        assert!(install(&mut r, "slack", fp, vec![], 1, spawn_held));
        crate::net::resume_outbound();
        let now = crate::net::proxy_url();
        assert_eq!(take_channels_off_proxy(&mut r, &now), vec!["slack"]);
        assert!(held_gone.await.is_err());
        crate::net::set_proxy(None);
    }

    #[tokio::test]
    async fn channels_on_the_current_route_keep_running() {
        let mut r = Registry::default();
        crate::net::set_proxy(Some(TOR.into()));
        let (spawn, mut gone) = parked();
        assert!(install(&mut r, "matrix", fp, vec![], 1, spawn));
        assert_eq!(r.proxy_at["matrix"].as_deref(), Some(TOR));
        // Saving settings without a proxy change touches nothing.
        let now = crate::net::proxy_url();
        assert!(take_channels_off_proxy(&mut r, &now).is_empty());
        // Starting it again with the same config and route is a no-op.
        let (again, _unused) = parked();
        assert!(!install(&mut r, "matrix", fp, vec![], 1, again));
        tokio::task::yield_now().await;
        assert!(gone
            .try_recv()
            .is_err_and(|e| e == tokio::sync::oneshot::error::TryRecvError::Empty));
        // Under a new route the restart replaces the task.
        crate::net::set_proxy(None);
        let (fresh, _fresh_gone) = parked();
        assert!(install(&mut r, "matrix", fp, vec![], 1, fresh));
        assert!(gone.await.is_err());
        assert_eq!(r.proxy_at["matrix"], None);
        // A finished task has no open connection to restart.
        r.tasks.get("matrix").unwrap().abort();
        while !r.tasks["matrix"].is_finished() {
            tokio::task::yield_now().await;
        }
        crate::net::set_proxy(Some(TOR.into()));
        let now = crate::net::proxy_url();
        assert!(take_channels_off_proxy(&mut r, &now).is_empty());
        crate::net::set_proxy(None);
    }

    #[tokio::test]
    async fn a_channel_that_cannot_restart_stays_stopped_and_says_why() {
        let (ok, bad) = ("test-restart-ok", "test-restart-bad");
        let ids: Vec<String> = {
            let mut r = REG.lock();
            [ok, bad]
                .into_iter()
                .map(|c| {
                    r.status.insert(
                        c.to_string(),
                        ChannelStatus {
                            channel: c.to_string(),
                            ..Default::default()
                        },
                    );
                    note_opened(&mut r, seen_key(c, "room", "u1"), now_unix(), true)
                })
                .collect()
        };
        let started = std::sync::Arc::new(Mutex::new(Vec::new()));
        let log = started.clone();
        restart_channels(vec![ok.to_string(), bad.to_string()], move |c| {
            let log = log.clone();
            async move {
                log.lock().push(c.clone());
                if c == "test-restart-bad" {
                    Err("the channel is turned off".to_string())
                } else {
                    Ok(())
                }
            }
        })
        .await;
        assert_eq!(*started.lock(), vec![ok.to_string(), bad.to_string()]);
        let r = REG.lock();
        assert_eq!(r.status[ok].last_error, None);
        assert!(r.open.contains_key(&ids[0]));
        let err = r.status[bad].last_error.clone().unwrap_or_default();
        assert!(err.contains("could not start again"), "{err}");
        assert!(!r.status[bad].running);
        assert!(!r.open.contains_key(&ids[1]));
    }

    #[test]
    fn every_proxy_change_restarts_chat_connections() {
        // Settings saves (proxy set, changed or cleared) and the end of a hold.
        let settings = include_str!("../settings.rs");
        let save = &settings[settings.find("fn save_inner_with(").unwrap()..];
        let save = &save[..save.find("\n}\n").unwrap()];
        assert!(save.contains("crate::messaging::after_proxy_change();"));
        let misc = include_str!("../commands/misc.rs");
        let resume = &misc[misc.find("pub fn web_proxy_resume(").unwrap()..];
        let resume = &resume[..resume.find("\n}\n").unwrap()];
        assert!(resume.contains("crate::messaging::after_proxy_change();"));
    }

    #[test]
    fn email_senders_compare_case_insensitively() {
        let allowed: HashSet<String> = ["Me@Example.com".to_string()].into_iter().collect();
        assert!(sender_in("email", &allowed, "me@example.com"));
        assert!(!sender_in("telegram", &allowed, "me@example.com"));
    }
}
