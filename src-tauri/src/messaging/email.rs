//! Email connector — IMAP (receive) + SMTP (send) over TLS, all pure-Rust rustls.
//!
//! Receive: every ~20s INBOX is checked for messages newer than a persisted
//! UID cursor tied to the account and mailbox generation (a first start, or a
//! different account, only records the cursor, so old mail is never treated
//! as new instructions). For each message only the size and headers
//! are fetched first. The body is downloaded only for a message with exactly
//! one From address that is allowlisted, whose domain the trusted receiving
//! server authenticated (DMARC or aligned DKIM pass), and that is under the
//! size cap. Because a signed message stays valid when it is delivered again,
//! it must also name this mailbox in To or Cc, have been written at most 30
//! minutes before the server received it, and not be a copy of a message
//! already run (Message-IDs and signatures are remembered beside the cursor);
//! every DKIM signature whose domain may align with the From domain must sign
//! the From, To or Cc and Date lines and the whole body. A header block that
//! can be read more than one way, or that hides a signature the server
//! checked, is refused. The body is parsed on
//! a separate large-stack thread under a time budget, so malformed mail
//! cannot crash or stall the app. Mail that is not
//! accepted is left unread. Send: SMTP through the proxy-aware dialer, marked
//! as an automatic reply. `ctx.token` / `token` is the account PASSWORD; the
//! username + host/port config come from `ctx.fields` / `fields`.

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures::TryStreamExt;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::Value;

use lettre::message::header::{Header, HeaderName, HeaderValue};
use lettre::message::Mailbox;
use lettre::transport::smtp::authentication::{Credentials, Mechanism};
use lettre::transport::smtp::client::{AsyncSmtpConnection, TlsParameters};
use lettre::transport::smtp::extension::ClientId;
use lettre::Message;

use mail_parser::MessageParser;

use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::TlsConnector;

use super::mail_auth::{self, AuthVerdict};
use super::{accept, bump_blocked, emit_mail, set_error, set_username, GwCtx};

/// How long to wait between IMAP polls.
const POLL_SECS: u64 = 20;
/// Largest message whose body is downloaded.
const MAX_MESSAGE_BYTES: u32 = 2 * 1024 * 1024;
/// Header bytes fetched per message; a header block this large is refused.
const MAX_HEADER_BYTES: usize = 64 * 1024;
/// New messages handled per poll; the rest wait for the next poll.
const MAX_PER_POLL: usize = 25;
/// Most `multipart` / `message/` markers accepted in one message.
const MAX_MIME_MARKERS: usize = 64;
/// Longest body text handed to the agent.
const MAX_BODY_CHARS: usize = 20_000;
/// Stack for the parse thread: deep MIME nesting is freed recursively.
const PARSE_STACK_BYTES: usize = 256 * 1024 * 1024;
/// Time allowed for one body parse.
const PARSE_BUDGET: Duration = Duration::from_secs(30);
/// Parse threads allowed to run at once (a timed-out parse keeps its thread).
const MAX_PARSES_IN_FLIGHT: usize = 2;
/// Longest a message may have been written before it reached the mailbox.
const MAX_AGE_SECS: i64 = 30 * 60;
/// How far a message's Date may be ahead of its arrival (clock skew).
const MAX_SKEW_SECS: i64 = 10 * 60;
/// How long, and how many, handled messages are remembered.
const HANDLED_KEEP_SECS: i64 = 2 * 24 * 3600;
const HANDLED_MAX: usize = 4096;

const SETUP_HINT: &str = "set “Trusted mail server” in the Email channel to the server name your provider writes first in the Authentication-Results header (Gmail: mx.google.com; Microsoft 365 and Outlook.com write no server name there and are not supported yet)";

static PARSES_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

const PARSER_BUSY: &str = "the mail parser is still busy with an earlier message";

/// Tries for one message whose download or parse fails for a passing reason,
/// before it is skipped with a notice.
const MAX_TRIES: u32 = 3;

/// The message currently being retried: (cursor prefix, UID, failed tries).
static RETRY: Lazy<Mutex<Option<(String, u32, u32)>>> = Lazy::new(|| Mutex::new(None));

fn field_str(fields: &Value, key: &str) -> Option<String> {
    fields
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn field_port(fields: &Value, key: &str, default: u16) -> u16 {
    fields
        .get(key)
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0 && *n <= u64::from(u16::MAX))
        .map(|n| n as u16)
        .or_else(|| {
            // tolerate a numeric port stored as a string
            fields
                .get(key)
                .and_then(|v| v.as_str())
                .and_then(|s| s.trim().parse::<u16>().ok())
        })
        .filter(|p| *p != 0)
        .unwrap_or(default)
}

/// TLS handshake over an already-dialed stream with the shared configuration.
async fn tls_handshake(
    host: &str,
    tcp: TcpStream,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, String> {
    let connector = TlsConnector::from(super::transport::tls_config());
    let server_name =
        ServerName::try_from(host.to_string()).map_err(|_| format!("invalid hostname: {host}"))?;
    tokio::time::timeout(Duration::from_secs(10), connector.connect(server_name, tcp))
        .await
        .map_err(|_| format!("TLS handshake to {host} timed out"))?
        .map_err(|e| format!("TLS handshake to {host} failed: {e}"))
}

type ImapSession = async_imap::Session<tokio_rustls::client::TlsStream<TcpStream>>;

/// Log in to IMAP and return an authenticated session. The greeting is read
/// before LOGIN (required by async-imap for a freshly-wrapped stream).
async fn imap_login(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> Result<ImapSession, String> {
    let tcp = super::transport::dial(host, port, super::transport::Reach::Lan).await?;
    let tls = tls_handshake(host, tcp).await?;
    let mut client = async_imap::Client::new(tls);
    // Consume the server greeting.
    let _greeting = client
        .read_response()
        .await
        .ok_or_else(|| "no IMAP greeting".to_string())?
        .map_err(|e| format!("IMAP greeting error: {e}"))?;
    tokio::time::timeout(Duration::from_secs(20), client.login(username, password))
        .await
        .map_err(|_| "IMAP login timed out".to_string())?
        .map_err(|(e, _client)| format!("IMAP login failed: {e}"))
}

pub async fn validate(token: &str, fields: &Value) -> Result<String, String> {
    if token.trim().is_empty() {
        return Err("no password stored".into());
    }
    let host = field_str(fields, "imap_host").ok_or("imap_host not set")?;
    let port = field_port(fields, "imap_port", 993);
    let username = field_str(fields, "username").ok_or("username not set")?;

    let mut session = imap_login(&host, port, &username, token).await?;
    // Verify we can actually open the mailbox before declaring success.
    tokio::time::timeout(Duration::from_secs(20), session.select("INBOX"))
        .await
        .map_err(|_| "select INBOX timed out".to_string())?
        .map_err(|e| format!("select INBOX failed: {e}"))?;
    let _ = session.logout().await;
    let trusted =
        mail_auth::parse_trusted_ids(&field_str(fields, "auth_serv_id").unwrap_or_default());
    if trusted.is_empty() {
        return Err(format!(
            "connected ({username}), but incoming mail will be ignored until you {SETUP_HINT}"
        ));
    }
    Ok(format!("connected ({username})"))
}

/// True if a message looks machine-generated (autoresponder, mailing list,
/// bounce, no-reply sender). Replying to such mail risks an infinite ping-pong
/// loop that bills agent tokens every cycle (review H3), so we never act on it.
fn is_automated(parsed: &mail_parser::Message, from_addr_lc: &str) -> bool {
    // RFC 3834: anything not "no" is an automatic message.
    if let Some(v) = parsed.header_raw("Auto-Submitted") {
        if !v.trim().eq_ignore_ascii_case("no") {
            return true;
        }
    }
    // Mailing lists / bulk senders.
    if parsed.header_raw("List-Id").is_some()
        || parsed.header_raw("List-Unsubscribe").is_some()
        || parsed.header_raw("X-Auto-Response-Suppress").is_some()
    {
        return true;
    }
    if let Some(v) = parsed.header_raw("Precedence") {
        let v = v.trim().to_ascii_lowercase();
        if v == "bulk" || v == "list" || v == "junk" || v == "auto_reply" {
            return true;
        }
    }
    // no-reply / daemon style local-parts.
    let local = from_addr_lc.split('@').next().unwrap_or("");
    const BLOCK: &[&str] = &[
        "no-reply",
        "noreply",
        "do-not-reply",
        "donotreply",
        "mailer-daemon",
        "postmaster",
        "bounce",
        "bounces",
        "daemon",
    ];
    BLOCK.iter().any(|p| local_part_token_match(local, p))
}

/// True if `needle` appears in `local` as a whole token (bounded by the
/// start/end of the string or a `-._+` separator), or equals it. Review L19:
/// the old `local.contains(p)` flagged `academon@` (contains "daemon") and
/// `bounceback.bob@` (contains "bounce") as automated, dropping legitimate human
/// senders before the allowlist check. Boundary matching keeps `mailer-daemon`,
/// `bounce.handler`, etc. while sparing those.
fn local_part_token_match(local: &str, needle: &str) -> bool {
    if local == needle {
        return true;
    }
    let is_sep = |c: char| matches!(c, '-' | '.' | '_' | '+');
    let mut from = 0;
    while let Some(rel) = local[from..].find(needle) {
        let i = from + rel;
        let before_ok = i == 0 || local[..i].chars().next_back().is_some_and(is_sep);
        let end = i + needle.len();
        let after_ok = end == local.len() || local[end..].chars().next().is_some_and(is_sep);
        if before_ok && after_ok {
            return true;
        }
        from = i + 1;
    }
    false
}

/// Header facts read before any body is downloaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Accepted {
    pub from: String,
    pub from_lc: String,
    pub from_name: String,
    pub subject: String,
    pub message_id: Option<String>,
    /// Hashed Message-ID and DKIM signatures; a message carrying any key
    /// already handled is a copy sent again.
    pub replay_keys: Vec<String>,
}

/// Verdict on a message from its size and headers alone.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Screen {
    /// Own or machine-generated mail: ignore without counting.
    Drop,
    /// Refused; counts as blocked. The note explains a refusal of mail from an
    /// allowed sender and is shown in the channel status.
    Block(Option<String>),
    Accept(Accepted),
}

struct HeaderInfo {
    addr: String,
    name: Option<String>,
    subject: String,
    message_id: Option<String>,
    automated: bool,
    /// Addresses in To and in Cc, lowercase.
    to: Vec<String>,
    cc: Vec<String>,
    /// The Date line as a Unix time.
    date: Option<i64>,
}

fn addresses(a: Option<&mail_parser::Address>) -> Vec<String> {
    a.map(|a| {
        a.iter()
            .filter_map(|x| x.address())
            .map(|x| x.trim().to_lowercase())
            .collect()
    })
    .unwrap_or_default()
}

fn read_header_info(header: &[u8]) -> Option<HeaderInfo> {
    let m = MessageParser::default().parse_headers(header)?;
    let list = m.from()?.as_list()?;
    if list.len() != 1 {
        return None;
    }
    let addr = list[0].address()?.trim().to_string();
    let name = list[0]
        .name()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let automated = is_automated(&m, &addr.to_lowercase());
    Some(HeaderInfo {
        subject: m.subject().unwrap_or("").trim().chars().take(200).collect(),
        message_id: m
            .message_id()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        addr,
        name,
        automated,
        to: addresses(m.to()),
        cc: addresses(m.cc()),
        date: m.date().filter(|d| d.is_valid()).map(|d| d.to_timestamp()),
    })
}

/// Most extra addresses read from “Also addressed as”.
const MAX_ALSO_ADDRESSED: usize = 20;

/// The addresses mail for this mailbox may name in To or Cc: the account's
/// own address first, then the ones listed under “Also addressed as”.
#[derive(Debug, Clone)]
pub(crate) struct OwnAddresses(Vec<String>);

impl OwnAddresses {
    pub(crate) fn new(own: &str, also: &str) -> Self {
        let mut list = vec![own.trim().to_lowercase()];
        for a in also.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
            let a = a.trim().to_lowercase();
            let plain = a
                .split_once('@')
                .is_some_and(|(l, d)| !l.is_empty() && !d.is_empty() && !d.contains('@'));
            if plain && !list.contains(&a) && list.len() <= MAX_ALSO_ADDRESSED {
                list.push(a);
            }
        }
        Self(list)
    }

    /// The account's own address (lowercase).
    fn primary(&self) -> &str {
        &self.0[0]
    }

    /// `addr` reaches this mailbox.
    fn named_by(&self, addr: &str) -> bool {
        self.0.iter().any(|own| addressed_to(addr, own))
    }
}

/// `addr` is `own`, the same mailbox with a `+tag`, or for Gmail the same
/// address with other dots or the googlemail.com domain.
fn addressed_to(addr: &str, own_lc: &str) -> bool {
    if addr == own_lc {
        return true;
    }
    let (Some((local, domain)), Some((own_local, own_domain))) =
        (addr.rsplit_once('@'), own_lc.rsplit_once('@'))
    else {
        return false;
    };
    let base = |l: &str| l.split_once('+').map_or(l, |(b, _)| b).to_string();
    let gmail = |d: &str| d == "gmail.com" || d == "googlemail.com";
    if gmail(own_domain) {
        return gmail(domain)
            && !own_local.contains('+')
            && base(local).replace('.', "") == own_local.replace('.', "");
    }
    domain == own_domain && !own_local.contains('+') && base(local) == own_local
}

/// Refuse a message that passed sender authentication but may be a copy of
/// other mail sent again: a DKIM signature stays valid when a message is
/// redelivered byte for byte, so the message must name this mailbox, be
/// fresh when it arrives, and every signature that may vouch for its sender
/// must sign the lines these checks read and the whole body. Returns those
/// signatures.
fn replay_check(
    fields: &[mail_auth::RawHeader],
    info: &HeaderInfo,
    arrived: Option<i64>,
    own: &OwnAddresses,
    trusted: &[String],
    from_domain: &str,
) -> Result<Vec<mail_auth::DkimSignature>, String> {
    for name in ["To", "Cc", "Date", "Message-ID"] {
        if mail_auth::count_named(fields, name) > 1 {
            return Err(format!("it has more than one {name} line"));
        }
    }
    if info.message_id.is_none() {
        return Err("it has no Message-ID line".into());
    }
    let Some(date) = info.date else {
        return Err("it has no readable Date line".into());
    };
    let in_to = info.to.iter().any(|a| own.named_by(a));
    let in_cc = info.cc.iter().any(|a| own.named_by(a));
    if !in_to && !in_cc {
        return Err(format!(
            "it is not addressed to {} in its To or Cc line (copies of mail sent to others are refused; list other addresses of this mailbox under “Also addressed as”)",
            own.primary()
        ));
    }
    let Some(arrived) = arrived else {
        return Err("the mail server did not say when it arrived".into());
    };
    if arrived - date > MAX_AGE_SECS || date - arrived > MAX_SKEW_SECS {
        return Err(format!(
            "its Date is not within {} minutes of when it reached the mailbox (old mail sent again is refused)",
            MAX_AGE_SECS / 60
        ));
    }
    let vouching = mail_auth::vouching_signatures(fields, trusted, from_domain)?;
    if vouching.iter().any(|s| s.partial_body) {
        return Err(
            "its DKIM signature covers only the start of the body (an l= tag), so text could have been added after it".into(),
        );
    }
    // The signature must fix who the message is for and when it was written;
    // a copy is caught by its Message-ID or its signature (see replay_keys).
    let recipient = if in_to { "to" } else { "cc" };
    let needed = ["from", recipient, "date"];
    let uncovered = vouching
        .iter()
        .any(|s| !needed.iter().all(|n| s.signed.iter().any(|f| f == n)));
    if uncovered {
        return Err(format!(
            "its DKIM signature does not sign its From, {} and Date lines, so a copy could be readdressed to this mailbox. Mail from providers that leave these lines unsigned (Outlook.com and Microsoft 365 usually leave To unsigned) cannot be accepted",
            if in_to { "To" } else { "Cc" }
        ));
    }
    Ok(vouching)
}

/// Short hash of one replay key.
fn handled_key(kind: &str, value: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(kind.as_bytes());
    h.update(b"\n");
    h.update(value);
    h.finalize()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The keys a copy of this message would share with it: its Message-ID and
/// each signature that may vouch for its sender, as a verifier decodes it.
fn replay_keys(message_id: &str, vouching: &[mail_auth::DkimSignature]) -> Vec<String> {
    let mut keys = vec![handled_key("id", message_id.to_lowercase().as_bytes())];
    for s in vouching.iter().filter(|s| !s.signature.is_empty()) {
        keys.push(handled_key("sig", &s.signature));
    }
    keys
}

/// Messages already run, by replay key with the time each was recorded. Kept
/// beside the cursor, so a restart still refuses a copy of one.
#[derive(Default)]
struct Handled {
    entries: Vec<(i64, String)>,
}

impl Handled {
    fn load(now: i64) -> Self {
        let mut h = Self::parse(&super::load_state("email", "handled").unwrap_or_default());
        h.prune(now);
        h
    }

    fn parse(text: &str) -> Self {
        let entries = text
            .lines()
            .filter_map(|l| {
                let (t, k) = l.trim().split_once(' ')?;
                Some((t.parse().ok()?, k.to_string()))
            })
            .collect();
        Self { entries }
    }

    fn seen(&self, keys: &[String]) -> bool {
        self.entries.iter().any(|(_, k)| keys.contains(k))
    }

    fn prune(&mut self, now: i64) {
        self.entries.retain(|(t, _)| now - *t < HANDLED_KEEP_SECS);
        let over = self.entries.len().saturating_sub(HANDLED_MAX);
        self.entries.drain(..over);
    }

    fn record(&mut self, keys: &[String], now: i64) {
        self.entries.extend(keys.iter().map(|k| (now, k.clone())));
        self.prune(now);
        let text: String = self
            .entries
            .iter()
            .map(|(t, k)| format!("{t} {k}\n"))
            .collect();
        super::save_state("email", "handled", &text);
    }
}

/// Decide from size + headers whether a message may be downloaded and run.
pub(crate) fn screen_message(
    header: &[u8],
    size: Option<u32>,
    arrived: Option<i64>,
    own: &OwnAddresses,
    trusted: &[String],
    allowed: impl Fn(&str) -> bool,
) -> Screen {
    if header.len() >= MAX_HEADER_BYTES {
        return Screen::Block(None);
    }
    let info = std::panic::catch_unwind(|| read_header_info(header))
        .ok()
        .flatten();
    let Some(info) = info else {
        return Screen::Block(None);
    };
    // Every check below must read the same fields as the parser and the
    // receiving server; a block that can be read another way is refused.
    let Some(fields) = mail_auth::split_header_block(header) else {
        let from = info.addr.to_lowercase();
        return Screen::Block(allowed(&from).then(|| {
            format!(
                "A message from {} was ignored: its header lines can be read in more than one way.",
                info.addr
            )
        }));
    };
    // More than one From makes "who sent this" ambiguous between this check
    // and the receiving server's.
    if mail_auth::count_named(&fields, "From") != 1 {
        return Screen::Block(None);
    }
    let from_lc = info.addr.to_lowercase();
    let Some((_, domain)) = from_lc.rsplit_once('@') else {
        return Screen::Block(None);
    };
    if from_lc == own.primary() || info.automated {
        return Screen::Drop;
    }
    if !allowed(&from_lc) {
        return Screen::Block(None);
    }
    let addr = &info.addr;
    if size.is_none_or(|s| s > MAX_MESSAGE_BYTES) {
        return Screen::Block(Some(format!(
            "A message from {addr} was ignored: it is larger than 2 MB (attachments are not read)."
        )));
    }
    match mail_auth::evaluate(&fields, trusted, domain) {
        AuthVerdict::Pass => {}
        AuthVerdict::NotConfigured => {
            return Screen::Block(Some(format!(
                "Mail from {addr} was ignored: {SETUP_HINT}."
            )))
        }
        AuthVerdict::NoTrustedResult => return Screen::Block(Some(format!(
            "Mail from {addr} was ignored: it carries no Authentication-Results header from your trusted mail server. Check the “Trusted mail server” setting (Microsoft 365 and Outlook.com write no server name there and are not supported yet)."
        ))),
        AuthVerdict::Fail => return Screen::Block(Some(format!(
            "Mail from {addr} was ignored: your mail server could not confirm it came from {domain} (no DMARC or aligned DKIM pass)."
        ))),
    }
    let vouching = match replay_check(&fields, &info, arrived, own, trusted, domain) {
        Ok(v) => v,
        Err(why) => {
            return Screen::Block(Some(format!("A message from {addr} was ignored: {why}.")))
        }
    };
    let message_id = info.message_id.clone().unwrap_or_default();
    Screen::Accept(Accepted {
        from: info.addr.clone(),
        from_name: info.name.clone().unwrap_or_else(|| info.addr.clone()),
        from_lc: from_lc.clone(),
        subject: info.subject,
        replay_keys: replay_keys(&message_id, &vouching),
        message_id: info.message_id,
    })
}

fn count_ci(hay: &[u8], needle: &[u8]) -> usize {
    hay.windows(needle.len()).filter(|w| *w == needle).count()
}

/// `multipart` + `message/` markers in the raw message (case-insensitive).
fn mime_markers(raw: &[u8]) -> usize {
    let lower = raw.to_ascii_lowercase();
    count_ci(&lower, b"multipart") + count_ci(&lower, b"message/")
}

/// Renames the types that make the parser open a mail inside this one, so it
/// stays a plain attachment. Its text is not read anyway, and the parser copies
/// the whole rest of the mail for every level it opens. The type is on the
/// first line of its header, where the parser looks for it.
fn keep_inner_mail_closed(raw: &mut [u8]) {
    const NAME: &[u8] = b"content-type";
    const INNER: [(&[u8], &[u8], &[u8]); 3] = [
        (b"message", b"rfc822", b"rfc-82"),
        (b"message", b"global", b"glob-l"),
        (b"multipart", b"digest", b"dig-st"),
    ];
    let find = |hay: &[u8], needle: &[u8]| {
        hay.windows(needle.len())
            .position(|w| w.eq_ignore_ascii_case(needle))
    };
    for line in raw.split_mut(|b| *b == b'\n') {
        let Some(at) = find(line, NAME) else { continue };
        let value = &mut line[at + NAME.len()..];
        for (kind, sub, closed) in INNER {
            let Some(start) = find(value, kind) else {
                continue;
            };
            let mut from = start + kind.len();
            while let Some(hit) = find(&value[from..], sub) {
                let end = from + hit + sub.len();
                value[from + hit..end].copy_from_slice(closed);
                from = end;
            }
        }
    }
}

/// Plain-text body of a raw message. Runs on the parse thread; the parsed
/// tree is also dropped there.
fn body_text_of(raw: &mut [u8]) -> Option<String> {
    keep_inner_mail_closed(raw);
    let m = MessageParser::default().parse(&*raw)?;
    let text = m
        .body_text(0)
        .map(|c| c.trim().chars().take(MAX_BODY_CHARS).collect::<String>())
        .unwrap_or_default();
    Some(text)
}

/// Parse a message body on a dedicated large-stack thread with a time budget.
/// Panics, deep nesting and slow inputs become an error for this message only.
async fn parse_body(mut raw: Vec<u8>) -> Result<String, String> {
    if mime_markers(&raw) > MAX_MIME_MARKERS {
        return Err("it has too many MIME parts".into());
    }
    if PARSES_IN_FLIGHT.fetch_add(1, Ordering::SeqCst) >= MAX_PARSES_IN_FLIGHT {
        PARSES_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
        return Err(PARSER_BUSY.into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Option<String>, ()>>();
    let spawned = std::thread::Builder::new()
        .name("email-parse".into())
        .stack_size(PARSE_STACK_BYTES)
        .spawn(move || {
            struct Done;
            impl Drop for Done {
                fn drop(&mut self) {
                    PARSES_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
                }
            }
            let _done = Done;
            let r = std::panic::catch_unwind(AssertUnwindSafe(|| body_text_of(&mut raw)));
            drop(raw);
            let _ = tx.send(r.map_err(|_| ()));
        });
    if let Err(e) = spawned {
        PARSES_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
        return Err(format!("could not start the mail parser: {e}"));
    }
    match tokio::time::timeout(PARSE_BUDGET, rx).await {
        Ok(Ok(Ok(Some(text)))) => Ok(text),
        Ok(Ok(Ok(None))) => Err("it could not be parsed".into()),
        Ok(Ok(Err(()))) => Err("the mail parser failed on it".into()),
        Ok(Err(_)) => Err("the mail parser stopped".into()),
        Err(_) => Err("it took too long to parse".into()),
    }
}

/// Fetch one message's attributes; the stream is collected so the session's
/// borrow ends before the next command.
async fn fetch_uid(
    session: &mut ImapSession,
    uid: u32,
    query: &str,
) -> Result<Vec<async_imap::types::Fetch>, String> {
    let stream = tokio::time::timeout(
        Duration::from_secs(20),
        session.uid_fetch(uid.to_string(), query),
    )
    .await
    .map_err(|_| format!("fetch {uid} timed out"))?
    .map_err(|e| format!("fetch {uid} failed: {e}"))?;
    let all: Vec<async_imap::types::Fetch> =
        tokio::time::timeout(Duration::from_secs(30), stream.try_collect())
            .await
            .map_err(|_| format!("fetch {uid} collect timed out"))?
            .map_err(|e| format!("fetch {uid} collect failed: {e}"))?;
    Ok(all.into_iter().filter(|f| f.uid == Some(uid)).collect())
}

/// What a UID FETCH returned for one message.
#[derive(Debug, PartialEq)]
enum Part<T> {
    /// No response for this UID: the message has left the mailbox.
    Gone,
    /// Responses for this UID came back without the requested part.
    Missing,
    Found(T),
}

/// The first copy of a part among the responses that carry this UID;
/// responses for other messages (or with no UID) never stand in for it.
fn pick_part<F, T>(
    replies: &[F],
    uid: u32,
    uid_of: impl Fn(&F) -> Option<u32>,
    part: impl Fn(&F) -> Option<T>,
) -> Part<T> {
    let mut own = replies.iter().filter(|f| uid_of(f) == Some(uid)).peekable();
    if own.peek().is_none() {
        return Part::Gone;
    }
    own.find_map(part).map_or(Part::Missing, Part::Found)
}

/// After a failed read: `Err` to retry on a later poll, or `Ok(notice)` once
/// the message has failed `MAX_TRIES` times and is skipped.
fn read_failed(prefix: &str, uid: u32, from: &str, why: String) -> Result<String, String> {
    if retry_exhausted(prefix, uid) {
        Ok(format!(
            "A message from {from} could not be read after {MAX_TRIES} tries and was skipped ({why})."
        ))
    } else {
        Err(why)
    }
}

/// Best-effort `UID STORE <uid> +FLAGS (\Seen)`; drains the response stream so
/// the session stays in sync.
async fn mark_seen<T>(session: &mut async_imap::Session<T>, uid: u32)
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + std::fmt::Debug + Send,
{
    if let Ok(Ok(stream)) = tokio::time::timeout(
        Duration::from_secs(20),
        session.uid_store(uid.to_string(), "+FLAGS (\\Seen)"),
    )
    .await
    {
        let _ = tokio::time::timeout(Duration::from_secs(20), stream.try_collect::<Vec<_>>()).await;
    }
}

/// Short stable id of the mailbox a cursor belongs to.
fn account_key(host: &str, port: u16, username: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!(
        "{}\n{port}\n{}",
        host.trim().to_ascii_lowercase(),
        username.trim().to_lowercase()
    ));
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// Cursor text `account:uidvalidity:last-uid`.
fn format_cursor(account: &str, validity: u32, last: u32) -> String {
    format!("{account}:{validity}:{last}")
}

/// The last handled UID, if the cursor belongs to this account and mailbox
/// generation. Anything else counts as a first start.
fn cursor_last(saved: &str, account: &str, validity: u32) -> Option<u32> {
    let mut it = saved.trim().splitn(3, ':');
    let (a, v, u) = (it.next()?, it.next()?, it.next()?);
    (a == account && v.parse::<u32>().ok()? == validity).then_some(u.parse().ok()?)
}

/// Record a passing failure for `uid`; true once it has failed `MAX_TRIES`
/// times, when the caller skips it.
fn retry_exhausted(prefix: &str, uid: u32) -> bool {
    let mut r = RETRY.lock();
    let tries = match r.as_ref() {
        Some((p, u, n)) if p == prefix && *u == uid => n + 1,
        _ => 1,
    };
    if tries >= MAX_TRIES {
        *r = None;
        true
    } else {
        *r = Some((prefix.to_string(), uid, tries));
        false
    }
}

fn clear_retry() {
    *RETRY.lock() = None;
}

struct Account {
    host: String,
    port: u16,
    username: String,
    own: OwnAddresses,
    trusted: Vec<String>,
    key: String,
}

#[derive(Default)]
struct PollOutcome {
    notice: Option<String>,
    accepted: usize,
}

/// The notice to show after a poll: a new one replaces the old, a quiet poll
/// keeps it, and only a message that was run clears it.
fn carry_notice(prev: Option<String>, out: PollOutcome) -> Option<String> {
    match out.notice {
        Some(n) => Some(n),
        None if out.accepted > 0 => None,
        None => prev,
    }
}

/// Show a configuration problem and stay idle until the channel is restarted.
async fn idle(msg: String) {
    set_error("email", Some(msg));
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

pub async fn run(mut ctx: GwCtx) {
    // Email addresses are case-insensitive in practice; normalize the allowlist
    // so a case difference can't silently drop a permitted sender (review H4).
    ctx.allowed = ctx.allowed.iter().map(|s| s.to_lowercase()).collect();
    let Some(host) = field_str(&ctx.fields, "imap_host") else {
        return idle("imap_host not set".into()).await;
    };
    let port = field_port(&ctx.fields, "imap_port", 993);
    let Some(username) = field_str(&ctx.fields, "username") else {
        return idle("username not set".into()).await;
    };
    if ctx.token.trim().is_empty() {
        return idle("no password stored".into()).await;
    }
    let trusted =
        mail_auth::parse_trusted_ids(&field_str(&ctx.fields, "auth_serv_id").unwrap_or_default());
    if trusted.is_empty() {
        return idle(format!("Incoming mail is ignored: {SETUP_HINT}.")).await;
    }

    if !username.contains('@') {
        return idle(
            "Incoming mail is ignored: set “Email address” to the mailbox's full address. Replies are sent from it, and mail not addressed to it is refused.".into(),
        )
        .await;
    }

    set_username("email", Some(username.clone()));
    let acct = Account {
        key: account_key(&host, port, &username),
        host,
        port,
        own: OwnAddresses::new(
            &username,
            &field_str(&ctx.fields, "also_addressed_as").unwrap_or_default(),
        ),
        username,
        trusted,
    };
    let mut backoff = super::Backoff::new();
    let mut notice: Option<String> = None;
    let mut handled = Handled::load(super::now_unix());

    loop {
        match poll_once(&ctx, &acct, &mut handled).await {
            Ok(out) => {
                notice = carry_notice(notice, out);
                set_error("email", notice.clone());
                backoff.reset();
                tokio::time::sleep(Duration::from_secs(POLL_SECS)).await;
            }
            Err(e) => {
                set_error("email", Some(e));
                // Exponential backoff on transient IMAP/connect failures
                // (review M2) instead of a flat retry that hammers a down server.
                backoff.sleep().await;
            }
        }
    }
}

/// One IMAP poll cycle.
async fn poll_once(
    ctx: &GwCtx,
    acct: &Account,
    handled: &mut Handled,
) -> Result<PollOutcome, String> {
    let mut session = imap_login(&acct.host, acct.port, &acct.username, &ctx.token).await?;
    let mailbox = tokio::time::timeout(Duration::from_secs(20), session.select("INBOX"))
        .await
        .map_err(|_| "select INBOX timed out".to_string())?
        .map_err(|e| format!("select INBOX failed: {e}"))?;
    let validity = mailbox.uid_validity.unwrap_or(0);
    let prefix = format!("{}:{validity}", acct.key);
    let advance = |uid: u32| super::save_cursor("email", &format_cursor(&acct.key, validity, uid));

    let saved = super::load_cursor("email").unwrap_or_default();
    let Some(last) = cursor_last(&saved, &acct.key, validity) else {
        // First start, another account, or the mailbox was rebuilt: begin
        // after the newest message so existing mail is never run as new
        // instructions.
        let newest = match mailbox.uid_next {
            Some(n) => n.saturating_sub(1),
            None => {
                let all = tokio::time::timeout(Duration::from_secs(30), session.uid_search("ALL"))
                    .await
                    .map_err(|_| "search timed out".to_string())?
                    .map_err(|e| format!("search failed: {e}"))?;
                all.into_iter().max().unwrap_or(0)
            }
        };
        advance(newest);
        let _ = session.logout().await;
        return Ok(PollOutcome::default());
    };

    // UIDs are stable identifiers, unlike sequence numbers (review M6).
    let found = tokio::time::timeout(
        Duration::from_secs(20),
        session.uid_search(format!("UID {}:*", last.saturating_add(1))),
    )
    .await
    .map_err(|_| "search timed out".to_string())?
    .map_err(|e| format!("search failed: {e}"))?;
    let mut uids: Vec<u32> = found.into_iter().filter(|u| *u > last).collect();
    uids.sort_unstable();
    uids.truncate(MAX_PER_POLL);

    // The cursor moves past a message only once it is screened out or about
    // to be run, so a passing failure retries it on the next poll (at most
    // MAX_TRIES times) and a run never repeats.
    let mut out = PollOutcome::default();
    // A read that fails ends this poll; the session may be out of step.
    macro_rules! failed_read {
        ($uid:expr, $from:expr, $why:expr) => {
            match read_failed(&prefix, $uid, $from, $why) {
                Ok(note) => {
                    advance($uid);
                    out.notice = Some(note);
                    break;
                }
                Err(e) => return Err(e),
            }
        };
    }
    for uid in uids {
        let head = match fetch_uid(
            &mut session,
            uid,
            &format!("(UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER]<0.{MAX_HEADER_BYTES}>)"),
        )
        .await
        {
            Ok(h) => h,
            Err(e) => failed_read!(uid, "an unknown sender", e),
        };
        let uid_of = |f: &async_imap::types::Fetch| f.uid;
        let header = match pick_part(&head, uid, uid_of, |f| f.header().map(<[u8]>::to_vec)) {
            Part::Gone => {
                advance(uid);
                continue;
            }
            Part::Missing => {
                failed_read!(
                    uid,
                    "an unknown sender",
                    format!("no header came back for message {uid}")
                )
            }
            Part::Found(h) => h,
        };
        let size = match pick_part(&head, uid, uid_of, |f| f.size) {
            Part::Found(n) => Some(n),
            _ => None,
        };
        // When the server received it (INTERNALDATE), which the sender cannot set.
        let arrived = match pick_part(&head, uid, uid_of, |f| {
            f.internal_date().map(|d| d.timestamp())
        }) {
            Part::Found(t) => Some(t),
            _ => None,
        };
        let screen = screen_message(&header, size, arrived, &acct.own, &acct.trusted, |a| {
            ctx.allowed.contains(a)
        });
        let msg = match screen {
            Screen::Drop => {
                advance(uid);
                continue;
            }
            Screen::Block(note) => {
                advance(uid);
                bump_blocked("email");
                if note.is_some() {
                    out.notice = note;
                }
                continue;
            }
            Screen::Accept(m) => m,
        };
        if handled.seen(&msg.replay_keys) {
            advance(uid);
            bump_blocked("email");
            out.notice = Some(format!(
                "A message from {} was ignored: it is a copy of a message that was already run.",
                msg.from
            ));
            continue;
        }
        // Rate limit (also re-checks the allowlist).
        if !accept(ctx, &msg.from_lc) {
            out.notice = Some(format!(
                "A message from {} was not run: too many messages from this sender in the last minute.",
                msg.from
            ));
            advance(uid);
            continue;
        }
        // One byte past the cap, so an understated size is still refused.
        let query = format!("BODY.PEEK[]<0.{}>", MAX_MESSAGE_BYTES + 1);
        let body = match fetch_uid(&mut session, uid, &query).await {
            Ok(b) => b,
            Err(e) => failed_read!(uid, &msg.from, e),
        };
        let raw = match pick_part(&body, uid, uid_of, |f| f.body().map(<[u8]>::to_vec)) {
            Part::Gone => {
                advance(uid);
                continue;
            }
            Part::Missing => {
                failed_read!(
                    uid,
                    &msg.from,
                    format!("no body came back for message {uid}")
                )
            }
            Part::Found(b) => b,
        };
        if raw.len() > MAX_MESSAGE_BYTES as usize {
            advance(uid);
            out.notice = Some(format!(
                "A message from {} was ignored: it is larger than 2 MB.",
                msg.from
            ));
            continue;
        }
        let text = match parse_body(raw).await {
            Ok(t) => t,
            Err(why) if why == PARSER_BUSY => match read_failed(&prefix, uid, &msg.from, why) {
                Ok(note) => {
                    advance(uid);
                    out.notice = Some(note);
                    continue;
                }
                Err(why) => {
                    // Try again next poll; later messages wait behind it.
                    out.notice = Some(format!("A message from {} is waiting: {why}.", msg.from));
                    break;
                }
            },
            Err(why) => {
                advance(uid);
                out.notice = Some(format!("A message from {} was skipped: {why}.", msg.from));
                continue;
            }
        };
        advance(uid);
        clear_retry();
        handled.record(&msg.replay_keys, super::now_unix());
        mark_seen(&mut session, uid).await;
        let subject = if msg.subject.is_empty() {
            "(no subject)"
        } else {
            msg.subject.as_str()
        };
        let text = format!("Subject: {subject}\n\n{text}");
        // target == original-case reply address so send() routes the answer back.
        let thread = MailThread {
            message_id: msg.message_id.clone(),
            subject: msg.subject.clone(),
        };
        emit_mail(ctx, &msg.from, &msg.from_name, &text, thread);
        out.accepted += 1;
    }

    let _ = tokio::time::timeout(Duration::from_secs(10), session.logout()).await;
    Ok(out)
}

/// `Auto-Submitted: auto-replied` (RFC 3834): marks the reply as automatic so
/// autoresponders and other bots don't answer it.
#[derive(Clone)]
struct AutoSubmitted;

impl Header for AutoSubmitted {
    fn name() -> HeaderName {
        HeaderName::new_from_ascii_str("Auto-Submitted")
    }
    fn parse(_s: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Self)
    }
    fn display(&self) -> HeaderValue {
        HeaderValue::new(Self::name(), "auto-replied".to_string())
    }
}

/// `X-Auto-Response-Suppress: All`: asks Exchange-style responders not to reply.
#[derive(Clone)]
struct SuppressAutoResponse;

impl Header for SuppressAutoResponse {
    fn name() -> HeaderName {
        HeaderName::new_from_ascii_str("X-Auto-Response-Suppress")
    }
    fn parse(_s: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Self)
    }
    fn display(&self) -> HeaderValue {
        HeaderValue::new(Self::name(), "All".to_string())
    }
}

fn valid_message_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 250
        && id
            .chars()
            .all(|c| c.is_ascii_graphic() && c != '<' && c != '>')
}

fn reply_subject(orig: &str) -> String {
    let clean: String = orig.chars().filter(|c| !c.is_control()).take(200).collect();
    let clean = clean.trim();
    if clean.is_empty() {
        "Re: Froglips".to_string()
    } else if clean.to_ascii_lowercase().starts_with("re:") {
        clean.to_string()
    } else {
        format!("Re: {clean}")
    }
}

/// Build the reply: threaded to the original and marked as automatic.
pub(crate) fn build_reply(
    from: Mailbox,
    to: Mailbox,
    orig_subject: &str,
    orig_id: Option<&str>,
    body: String,
) -> Result<Message, String> {
    let mut b = Message::builder()
        .from(from)
        .to(to)
        .subject(reply_subject(orig_subject))
        .header(AutoSubmitted)
        .header(SuppressAutoResponse);
    if let Some(id) = orig_id.filter(|id| valid_message_id(id)) {
        b = b
            .in_reply_to(format!("<{id}>"))
            .references(format!("<{id}>"));
    }
    b.body(body)
        .map_err(|e| format!("build message failed: {e}"))
}

/// Implicit-TLS stream handed to lettre as an already-connected transport.
#[derive(Debug)]
struct SmtpTls(tokio_rustls::client::TlsStream<TcpStream>);

impl tokio::io::AsyncRead for SmtpTls {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for SmtpTls {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

impl lettre::transport::smtp::client::AsyncTokioStream for SmtpTls {
    fn peer_addr(&self) -> std::io::Result<std::net::SocketAddr> {
        self.0.get_ref().0.peer_addr()
    }
}

fn smtp_err(e: lettre::transport::smtp::Error) -> String {
    format!("smtp: {e}")
}

/// Deliver over SMTP: port 465 = implicit TLS, anything else = STARTTLS
/// (required; the password is never sent unencrypted). Dialed through the
/// proxy-aware dialer; the greeting names no local host.
async fn smtp_deliver(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    email: &Message,
) -> Result<(), String> {
    let hello = ClientId::Ipv4(std::net::Ipv4Addr::LOCALHOST);
    let tcp = super::transport::dial(host, port, super::transport::Reach::Lan).await?;
    let mut conn = if port == 465 {
        let tls = tls_handshake(host, tcp).await?;
        AsyncSmtpConnection::connect_with_transport(Box::new(SmtpTls(tls)), &hello)
            .await
            .map_err(smtp_err)?
    } else {
        let mut c = AsyncSmtpConnection::connect_with_transport(Box::new(tcp), &hello)
            .await
            .map_err(smtp_err)?;
        if !c.can_starttls() {
            c.abort().await;
            return Err("the SMTP server does not offer STARTTLS; refusing to send the password unencrypted".into());
        }
        let params = TlsParameters::new_rustls(host.to_string()).map_err(smtp_err)?;
        c.starttls(params, &hello).await.map_err(smtp_err)?;
        c
    };
    let creds = Credentials::new(username.to_string(), password.to_string());
    conn.auth(&[Mechanism::Plain, Mechanism::Login], &creds)
        .await
        .map_err(smtp_err)?;
    conn.send(email.envelope(), &email.formatted())
        .await
        .map_err(smtp_err)?;
    let _ = conn.quit().await;
    Ok(())
}

/// What a reply needs from the mail it answers.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct MailThread {
    pub message_id: Option<String>,
    pub subject: String,
}

pub(super) async fn send(
    token: &str,
    fields: &Value,
    target: &str,
    text: &str,
    thread: &MailThread,
) -> Result<(), String> {
    let smtp_host = field_str(fields, "smtp_host").ok_or("smtp_host not set")?;
    let smtp_port = field_port(fields, "smtp_port", 465);
    let username = field_str(fields, "username").ok_or("username not set")?;

    let from: Mailbox = username
        .parse()
        .map_err(|e| format!("bad from address {username}: {e}"))?;
    let to: Mailbox = target
        .parse()
        .map_err(|e| format!("bad recipient {target}: {e}"))?;

    let email = build_reply(
        from,
        to,
        &thread.subject,
        thread.message_id.as_deref(),
        text.to_string(),
    )?;

    tokio::time::timeout(
        Duration::from_secs(45),
        smtp_deliver(&smtp_host, smtp_port, &username, token, &email),
    )
    .await
    .map_err(|_| "smtp send timed out".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRUSTED: &str = "mx.example.net";
    /// The Date line of the test messages, as a Unix time.
    const SENT: i64 = 1_797_847_200;
    const DATE: &str = "Mon, 21 Dec 2026 10:00:00 +0000";

    fn hdr(extra: &str) -> Vec<u8> {
        format!(
            "Authentication-Results: mx.example.net; dmarc=pass header.from=example.org\r\n\
             {extra}From: Owner <owner@example.org>\r\nTo: Bot <bot@example.net>\r\n\
             Date: {DATE}\r\nSubject: hello\r\nMessage-ID: <abc@example.org>\r\n\r\n"
        )
        .into_bytes()
    }

    /// Screen a message that arrived when it was sent.
    fn screen(
        header: &[u8],
        size: Option<u32>,
        own_lc: &str,
        trusted: &[String],
        allowed: impl Fn(&str) -> bool,
    ) -> Screen {
        let own = OwnAddresses::new(own_lc, "");
        screen_message(header, size, Some(SENT), &own, trusted, allowed)
    }

    /// Screen a message for bot@example.net arriving at `arrived`.
    fn screen_at(h: &[u8], arrived: Option<i64>) -> Screen {
        let own = OwnAddresses::new("bot@example.net", "");
        screen_message(h, Some(10), arrived, &own, &trusted(), allow_owner)
    }

    fn allow_owner(a: &str) -> bool {
        a == "owner@example.org"
    }

    #[test]
    fn authenticated_allowed_sender_is_accepted() {
        let s = screen(
            &hdr(""),
            Some(1000),
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        match s {
            Screen::Accept(a) => {
                assert_eq!(a.from_lc, "owner@example.org");
                assert_eq!(a.subject, "hello");
                assert_eq!(a.message_id.as_deref(), Some("abc@example.org"));
            }
            other => panic!("expected accept, got {other:?}"),
        }
    }

    #[test]
    fn forged_from_without_a_trusted_pass_is_refused() {
        let forged =
            b"Authentication-Results: mx.example.net; dmarc=fail header.from=example.org\r\n\
            From: owner@example.org\r\n\r\n";
        let s = screen(
            forged,
            Some(1000),
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert!(matches!(s, Screen::Block(Some(_))), "{s:?}");
        // No trusted server configured: fail closed with a setup hint.
        let s2 = screen(&hdr(""), Some(1000), "bot@example.net", &[], allow_owner);
        assert!(
            matches!(&s2, Screen::Block(Some(n)) if n.contains("Trusted mail server")),
            "{s2:?}"
        );
    }

    #[test]
    fn two_from_headers_are_refused() {
        let s = screen(
            &hdr("From: second@other.example\r\n"),
            Some(1000),
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert_eq!(s, Screen::Block(None));
        let multi =
            b"Authentication-Results: mx.example.net; dmarc=pass header.from=example.org\r\n\
            From: owner@example.org, other@example.org\r\n\r\n";
        assert_eq!(
            screen(
                multi,
                Some(1000),
                "bot@example.net",
                &[TRUSTED.into()],
                allow_owner
            ),
            Screen::Block(None)
        );
    }

    #[test]
    fn strangers_large_and_automated_mail_are_not_downloaded() {
        let stranger = |_: &str| false;
        assert_eq!(
            screen(
                &hdr(""),
                Some(1000),
                "bot@example.net",
                &[TRUSTED.into()],
                stranger
            ),
            Screen::Block(None)
        );
        let big = screen(
            &hdr(""),
            Some(MAX_MESSAGE_BYTES + 1),
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert!(matches!(big, Screen::Block(Some(_))));
        let no_size = screen(
            &hdr(""),
            None,
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert!(matches!(no_size, Screen::Block(Some(_))));
        let auto = screen(
            &hdr("Auto-Submitted: auto-replied\r\n"),
            Some(10),
            "bot@example.net",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert_eq!(auto, Screen::Drop);
        let own = screen(
            &hdr(""),
            Some(10),
            "owner@example.org",
            &[TRUSTED.into()],
            allow_owner,
        );
        assert_eq!(own, Screen::Drop);
    }

    fn trusted() -> Vec<String> {
        vec![TRUSTED.into()]
    }

    /// A header from the owner with the given To/Cc block, DKIM line and Date.
    /// The trusted server reports the signature as passing when there is one.
    fn mail(rcpt: &str, dkim: &str, date: &str) -> Vec<u8> {
        let results = if dkim.is_empty() {
            "dmarc=pass header.from=example.org"
        } else {
            "dkim=pass header.d=example.org; dmarc=pass header.from=example.org"
        };
        mail_with(results, "owner@example.org", rcpt, dkim, date)
    }

    /// As [`mail`], with the trusted server's results and the From address given.
    fn mail_with(results: &str, from: &str, rcpt: &str, dkim: &str, date: &str) -> Vec<u8> {
        format!(
            "Authentication-Results: mx.example.net; {results}\r\n\
             {dkim}From: Owner <{from}>\r\n{rcpt}Date: {date}\r\n\
             Subject: hello\r\nMessage-ID: <m1@example.org>\r\n\r\n"
        )
        .into_bytes()
    }

    fn note(s: &Screen) -> String {
        match s {
            Screen::Block(Some(n)) => n.clone(),
            other => panic!("expected a refusal with a note, got {other:?}"),
        }
    }

    #[test]
    fn copies_of_other_mail_and_old_mail_are_refused() {
        let at = screen_at;
        // A signed reply the owner sent to someone else, delivered here.
        let to_other = mail("To: someone@evil.example\r\n", "", DATE);
        assert!(note(&at(&to_other, Some(SENT))).contains("not addressed to bot@example.net"));
        // The right mailbox, but written long before it arrived, or far ahead.
        let ok = mail("To: bot@example.net\r\n", "", DATE);
        assert!(note(&at(&ok, Some(SENT + 31 * 60))).contains("minutes"));
        assert!(note(&at(&ok, Some(SENT - 11 * 60))).contains("minutes"));
        // No arrival time from the server: refused.
        assert!(note(&at(&ok, None)).contains("arrived"));
        // A second Date or To line, or none at all, is refused.
        let two_dates = mail(
            "To: bot@example.net\r\nDate: Mon, 21 Dec 2026 11:00:00 +0000\r\n",
            "",
            DATE,
        );
        assert!(note(&at(&two_dates, Some(SENT))).contains("more than one Date"));
        let two_to = mail("To: bot@example.net\r\nTo: x@example.net\r\n", "", DATE);
        assert!(note(&at(&two_to, Some(SENT))).contains("more than one To"));
        let no_date = mail("To: bot@example.net\r\n", "", "not a date");
        assert!(note(&at(&no_date, Some(SENT))).contains("Date"));
        let no_id = String::from_utf8(ok.clone())
            .unwrap()
            .replace("Message-ID: <m1@example.org>\r\n", "");
        assert!(note(&at(no_id.as_bytes(), Some(SENT))).contains("Message-ID"));
        // An aligned signature that leaves To unsigned lets a copy name this
        // mailbox, so it is refused, and the note names the providers.
        let loose = mail(
            "To: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=example.org; s=s; h=From:Date:Subject:Message-ID:Content-Type:MIME-Version; b=QUJD\r\n",
            DATE,
        );
        let n = note(&at(&loose, Some(SENT)));
        assert!(
            n.contains("does not sign") && n.contains("Outlook.com"),
            "{n}"
        );
        // Cc-only delivery needs a signed Cc line.
        let cc_unsigned = mail(
            "To: a@example.org\r\nCc: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=example.org; s=s; h=from:to:date:message-id; b=QUJD\r\n",
            DATE,
        );
        assert!(note(&at(&cc_unsigned, Some(SENT))).contains("Cc"));
        // A signature over only the start of the body lets text be added.
        let partial = mail(
            "To: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=example.org; s=s; l=10; h=from:to:date; b=QUJD\r\n",
            DATE,
        );
        assert!(note(&at(&partial, Some(SENT))).contains("l= tag"));
        // A signature from a sibling subdomain of the From domain vouches
        // under relaxed alignment, so it must sign To as well; an extra
        // signature that does sign To does not stand in for it.
        let own = OwnAddresses::new("bot@example.net", "");
        let sib = |h: &[u8]| {
            screen_message(h, Some(10), Some(SENT), &own, &trusted(), |a| {
                a == "owner@a.example.org"
            })
        };
        let sibling_results =
            "dkim=pass header.d=b.example.org; dmarc=pass header.from=a.example.org";
        let sibling = |dkim: &str| {
            mail_with(
                sibling_results,
                "owner@a.example.org",
                "To: bot@example.net\r\n",
                dkim,
                DATE,
            )
        };
        let loose_sib =
            "DKIM-Signature: v=1; d=b.example.org; s=s; h=from:date:message-id:subject; b=QUJD\r\n";
        assert!(note(&sib(&sibling(loose_sib))).contains("does not sign"));
        let decoy = format!(
            "DKIM-Signature: v=1; d=a.example.org; s=s; h=from:to:date; b=RUZH\r\n{loose_sib}"
        );
        assert!(note(&sib(&sibling(&decoy))).contains("does not sign"));
    }

    #[test]
    fn signatures_the_server_checked_must_be_visible() {
        let own = OwnAddresses::new("bot@example.net", "");
        let sib = |h: &[u8]| {
            screen_message(h, Some(10), Some(SENT), &own, &trusted(), |a| {
                a == "owner@a.example.org"
            })
        };
        // The server verified a signature this header shows no trace of.
        let hidden = mail_with(
            "dkim=pass header.d=b.example.org; dmarc=pass header.from=a.example.org",
            "owner@a.example.org",
            "To: bot@example.net\r\n",
            "",
            DATE,
        );
        assert!(note(&sib(&hidden)).contains("not among its DKIM-Signature lines"));
        // A sibling-domain signature over From, To and Date is accepted, and
        // a copy of it is recognised by that signature.
        let good = mail_with(
            "dkim=pass header.d=b.example.org; dmarc=pass header.from=a.example.org",
            "owner@a.example.org",
            "To: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=b.example.org; s=s; h=from:to:date; b=QUJD\r\n",
            DATE,
        );
        match sib(&good) {
            Screen::Accept(a) => assert_eq!(a.replay_keys.len(), 2),
            other => panic!("expected accept, got {other:?}"),
        }
        // A signature identified only by its i= domain is matched to its d=,
        // and a sending service's own signature (not aligned) need not sign To.
        let esp = mail_with(
            "dkim=pass header.i=@mail.example.org; dkim=pass header.d=esp.example; dmarc=pass header.from=example.org",
            "owner@example.org",
            "To: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=example.org; s=s; h=from:to:date; b=QUJD\r\n\
             DKIM-Signature: v=1; d=esp.example; s=s; h=from:subject; b=RUZH\r\n",
            DATE,
        );
        match screen_at(&esp, Some(SENT)) {
            Screen::Accept(a) => assert_eq!(a.replay_keys.len(), 2),
            other => panic!("expected accept, got {other:?}"),
        }
    }

    #[test]
    fn header_cut_short_by_a_mixed_line_ending_is_refused() {
        // A field after a bare-LF blank line inside the header the server sent.
        let ok = String::from_utf8(mail(
            "To: bot@example.net\r\n",
            "DKIM-Signature: v=1; d=example.org; s=s; h=from:to:date; b=QUJD\r\n",
            DATE,
        ))
        .unwrap();
        assert!(matches!(
            screen_at(ok.as_bytes(), Some(SENT)),
            Screen::Accept(_)
        ));
        let cut = ok.replacen(
            "\r\n\r\n",
            "\r\n\nDKIM-Signature: v=1; d=example.org; s=t; h=from:date; b=RUZH\r\n\r\n",
            1,
        );
        assert!(note(&screen_at(cut.as_bytes(), Some(SENT))).contains("more than one way"));
    }

    #[test]
    fn padding_the_header_cannot_hide_the_signature_or_recipient() {
        // The owner's signature leaves To unsigned; pushing it and the To
        // line past the field cap must not let the message through.
        let dkim =
            "DKIM-Signature: v=1; d=example.org; s=s; h=from:date:message-id:subject; b=QUJD\r\n";
        let padded = format!(
            "Authentication-Results: mx.example.net; dkim=pass header.d=example.org; dmarc=pass header.from=example.org\r\n\
             From: Owner <owner@example.org>\r\nDate: {DATE}\r\nMessage-ID: <m1@example.org>\r\n\
             {}{dkim}To: bot@example.net\r\n\r\n",
            "X:\r\n".repeat(2000)
        );
        assert!(padded.len() < MAX_HEADER_BYTES);
        let n = note(&screen_at(padded.as_bytes(), Some(SENT)));
        assert!(n.contains("more than one way"), "{n}");
        // A stranger's unreadable header is refused without a note.
        let own = OwnAddresses::new("bot@example.net", "");
        assert_eq!(
            screen_message(
                padded.as_bytes(),
                Some(10),
                Some(SENT),
                &own,
                &trusted(),
                |_| false
            ),
            Screen::Block(None)
        );
        // Some padding under the cap changes nothing: the usual checks run.
        let light = padded.replacen(&"X:\r\n".repeat(2000), &"X:\r\n".repeat(50), 1);
        assert!(note(&screen_at(light.as_bytes(), Some(SENT))).contains("does not sign"));
        let signed = light.replace("h=from:date:message-id:subject", "h=from:to:date");
        assert!(matches!(
            screen_at(signed.as_bytes(), Some(SENT)),
            Screen::Accept(_)
        ));
    }

    #[test]
    fn fresh_mail_to_this_mailbox_is_accepted() {
        let own = "bot@example.net";
        let at = |h: &[u8], arrived: i64| screen_at(h, Some(arrived));
        let signed = "DKIM-Signature: v=1; d=example.org; s=s;\r\n h=from:to:cc:date:message-id:subject; b=QUJD\r\n  REVG\r\n";
        // Message-ID need not be signed: a copy still shares the signature.
        let no_id = "DKIM-Signature: v=1; d=example.org; s=s; h=from:to:date:subject; b=QUJD\r\n";
        for (rcpt, dkim, arrived) in [
            ("To: Bot <bot@example.net>\r\n", "", SENT + 5 * 60),
            ("To: bot+frog@example.net\r\n", signed, SENT),
            (
                "To: a@example.org\r\nCc: BOT@example.net\r\n",
                signed,
                SENT + 60,
            ),
            ("To: bot@example.net\r\n", signed, SENT - 5 * 60),
            ("To: bot@example.net\r\n", no_id, SENT),
        ] {
            match at(&mail(rcpt, dkim, DATE), arrived) {
                Screen::Accept(a) => {
                    let want = if dkim.is_empty() { 1 } else { 2 };
                    assert_eq!(a.replay_keys.len(), want, "{rcpt}");
                }
                other => panic!("{rcpt}: expected accept, got {other:?}"),
            }
        }
        // Another mailbox that only shares the start of the address is not this one.
        assert!(!addressed_to("bot2@example.net", own));
        assert!(!addressed_to("bot+x@other.example", own));
    }

    #[test]
    fn other_addresses_of_this_mailbox_are_recognised() {
        let own = OwnAddresses::new("bot@example.net", "Frog@Example.org, not-an-address; x@");
        assert_eq!(own.0, vec!["bot@example.net", "frog@example.org"]);
        let at = |h: &[u8]| screen_message(h, Some(10), Some(SENT), &own, &trusted(), allow_owner);
        assert!(matches!(
            at(&mail("To: frog@example.org\r\n", "", DATE)),
            Screen::Accept(_)
        ));
        assert!(
            note(&at(&mail("To: toad@example.org\r\n", "", DATE))).contains("Also addressed as")
        );
        // Gmail ignores dots and treats googlemail.com as gmail.com.
        let g = "bot.frog@gmail.com";
        for a in ["botfrog@gmail.com", "b.o.t.f.r.o.g+x@googlemail.com", g] {
            assert!(addressed_to(a, g), "{a}");
        }
        for a in [
            "botfrogs@gmail.com",
            "botfrog@example.com",
            "bot.frog@gmail.co",
        ] {
            assert!(!addressed_to(a, g), "{a}");
        }
        // Elsewhere dots matter.
        assert!(!addressed_to("b.ot@example.net", "bot@example.net"));
    }

    #[test]
    fn a_copy_of_a_handled_message_is_recognised_after_a_restart() {
        let keys_of = |h: &[u8]| match screen_at(h, Some(SENT)) {
            Screen::Accept(m) => m.replay_keys,
            other => panic!("{other:?}"),
        };
        let a = mail("To: bot@example.net\r\n", "", DATE);
        let keys = keys_of(&a);
        let now = super::super::now_unix();
        let mut h = Handled::default();
        assert!(!h.seen(&keys));
        h.record(&keys, now);
        assert!(h.seen(&keys));
        // Stored beside the cursor and read back.
        assert!(Handled::load(now).seen(&keys));
        // A copy with a new Message-ID and its signature spelled differently
        // (stray characters, other unused bits) is still the same message.
        let dkim =
            |b: &str| format!("DKIM-Signature: v=1; d=example.org; s=s; h=from:to:date; b={b}\r\n");
        let signed = mail("To: bot@example.net\r\n", &dkim("QUJDRA=="), DATE);
        let mut h2 = Handled::default();
        h2.record(&keys_of(&signed), now);
        let copy = String::from_utf8(mail("To: bot@example.net\r\n", &dkim("QU.JD RB=="), DATE))
            .unwrap()
            .replace("<m1@example.org>", "<other@example.org>");
        assert!(h2.seen(&keys_of(copy.as_bytes())));
        let unrelated = String::from_utf8(mail("To: bot@example.net\r\n", &dkim("QUJDRQ=="), DATE))
            .unwrap()
            .replace("<m1@example.org>", "<other@example.org>");
        assert!(!h2.seen(&keys_of(unrelated.as_bytes())));
        // Old entries are forgotten, and the store stays bounded.
        let mut old = Handled::parse(&format!("{} {}\n", now - HANDLED_KEEP_SECS - 1, keys[0]));
        old.prune(now);
        assert!(!old.seen(&keys));
        let mut many = Handled::default();
        for i in 0..HANDLED_MAX + 5 {
            many.entries.push((now, format!("k{i}")));
        }
        many.prune(now);
        assert_eq!(many.entries.len(), HANDLED_MAX);
        assert!(!many.seen(&["k0".to_string()]));
        super::super::save_state("email", "handled", "");
    }

    #[test]
    fn oversized_header_block_is_refused() {
        let mut h = hdr("");
        h.extend(std::iter::repeat_n(b'x', MAX_HEADER_BYTES));
        assert_eq!(
            screen(
                &h,
                Some(10),
                "bot@example.net",
                &[TRUSTED.into()],
                allow_owner
            ),
            Screen::Block(None)
        );
    }

    #[tokio::test]
    async fn deeply_nested_mail_is_refused_before_parsing() {
        let mut raw = b"From: owner@example.org\r\nContent-Type: message/rfc822\r\n\r\n".to_vec();
        for _ in 0..200 {
            raw.extend_from_slice(b"Content-Type:message/rfc822\r\n\r\n");
        }
        let e = parse_body(raw).await.unwrap_err();
        assert!(e.contains("MIME"), "{e}");
    }

    #[tokio::test]
    async fn a_mail_inside_this_one_stays_closed() {
        use base64::Engine;
        use mail_parser::PartType;
        // Nesting hidden in an encoded part escapes the marker count.
        let mut inner = Vec::new();
        for _ in 0..50 {
            inner.extend_from_slice(b"Content-Type:message/rfc822\r\n\r\n");
        }
        inner.extend_from_slice(b"Subject: deep\r\n\r\nbottom\r\n");
        let b64 = base64::engine::general_purpose::STANDARD.encode(&inner);
        let mail = |kind: &str| {
            format!(
                "From: owner@example.org\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
                 --b\r\nContent-Type: text/plain\r\n\r\nread this message\r\n\
                 --b\r\n{kind}\r\nContent-Transfer-Encoding: base64\r\n\r\n{b64}\r\n--b--\r\n"
            )
            .into_bytes()
        };
        let opened = |raw: &[u8]| {
            let m = MessageParser::default().parse(raw).unwrap();
            m.parts
                .iter()
                .any(|p| matches!(p.body, PartType::Message(_)))
        };
        for kind in [
            "Content-Type: message/rfc822",
            "content-type:MESSAGE/RFC822; name=x",
            "Content-Type : message (a note) / (another) global",
            "Content-Type: (message) message/rfc822",
        ] {
            let mut raw = mail(kind);
            assert!(opened(&raw), "{kind}");
            keep_inner_mail_closed(&mut raw);
            assert!(!opened(&raw), "{kind}");
            assert_eq!(
                parse_body(mail(kind)).await.unwrap(),
                "read this message",
                "{kind}"
            );
        }
        // Every part of a digest is a mail unless it says otherwise.
        let mut digest = String::from_utf8(mail("X-Part: mail"))
            .unwrap()
            .replace("multipart/mixed", "multipart/digest")
            .into_bytes();
        assert!(opened(&digest));
        keep_inner_mail_closed(&mut digest);
        assert!(!opened(&digest));
    }

    #[test]
    fn only_a_type_header_is_changed() {
        let text =
            b"Subject: rfc822 digest\r\nContent-Type: text/plain\r\n\r\nA message, global.\r\n";
        let mut raw = text.to_vec();
        keep_inner_mail_closed(&mut raw);
        assert_eq!(raw, text);
    }

    #[tokio::test]
    async fn parser_panic_is_contained() {
        // multipart/alternative with only text after an html-heavy sibling.
        let raw = concat!(
            "From: owner@example.org\r\nContent-Type: multipart/mixed; boundary=\"a\"\r\n\r\n",
            "--a\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n",
            "--b\r\nContent-Type: text/plain\r\n\r\nt\r\n",
            "--b\r\nContent-Type: text/html\r\n\r\n<p>1</p>\r\n",
            "--b\r\nContent-Type: text/html\r\n\r\n<p>2</p>\r\n",
            "--b\r\nContent-Type: text/html\r\n\r\n<p>3</p>\r\n--b--\r\n",
            "--a\r\nContent-Type: multipart/alternative; boundary=\"c\"\r\n\r\n",
            "--c\r\nContent-Type: text/plain\r\n\r\nonly text\r\n--c--\r\n--a--\r\n"
        );
        // Either parsed or reported as a per-message error; never a crash.
        let _ = parse_body(raw.as_bytes().to_vec()).await;
        let ok = parse_body(b"From: a@b.c\r\nSubject: s\r\n\r\nhello there\r\n".to_vec())
            .await
            .unwrap();
        assert_eq!(ok, "hello there");
    }

    #[test]
    fn reply_is_marked_automatic_and_threaded() {
        let m = build_reply(
            "bot@example.net".parse().unwrap(),
            "owner@example.org".parse().unwrap(),
            "status",
            Some("abc@example.org"),
            "body".into(),
        )
        .unwrap();
        let raw = String::from_utf8(m.formatted()).unwrap();
        assert!(raw.contains("Auto-Submitted: auto-replied"), "{raw}");
        assert!(raw.contains("X-Auto-Response-Suppress: All"), "{raw}");
        assert!(raw.contains("In-Reply-To: <abc@example.org>"), "{raw}");
        assert!(raw.contains("Subject: Re: status"), "{raw}");
        // A malformed id is left out rather than injected.
        let m2 = build_reply(
            "bot@example.net".parse().unwrap(),
            "owner@example.org".parse().unwrap(),
            "",
            Some("bad id\r\nBcc: x@y"),
            "body".into(),
        )
        .unwrap();
        let raw2 = String::from_utf8(m2.formatted()).unwrap();
        assert!(!raw2.contains("In-Reply-To"), "{raw2}");
        assert!(raw2.contains("Subject: Re: Froglips"), "{raw2}");
    }

    #[test]
    fn cursor_round_trip() {
        let a = account_key("imap.example.com", 993, "me@example.com");
        assert_eq!(cursor_last(&format_cursor(&a, 12, 345), &a, 12), Some(345));
        // Host and username case do not change the account.
        assert_eq!(a, account_key("IMAP.example.com", 993, "Me@example.com"));
        assert_eq!(cursor_last("junk", &a, 12), None);
        // A rebuilt mailbox starts over.
        assert_eq!(cursor_last(&format_cursor(&a, 12, 345), &a, 13), None);
    }

    #[test]
    fn cursor_from_another_account_starts_over() {
        let old = account_key("imap.example.com", 993, "me@example.com");
        let saved = format_cursor(&old, 1, 900);
        for new in [
            account_key("imap.other.example", 993, "me@example.com"),
            account_key("imap.example.com", 143, "me@example.com"),
            account_key("imap.example.com", 993, "you@example.com"),
        ] {
            // Same UIDVALIDITY, different mailbox: never reuse the old cursor.
            assert_eq!(cursor_last(&saved, &new, 1), None);
        }
        // The two-part form used before accounts were recorded starts over.
        assert_eq!(cursor_last("1:900", &old, 1), None);
    }

    #[test]
    fn passing_failures_retry_then_skip() {
        assert!(!retry_exhausted("k:1", 7));
        assert!(!retry_exhausted("k:1", 7));
        assert!(retry_exhausted("k:1", 7));
        // Another message starts its own count.
        assert!(!retry_exhausted("k:1", 8));
        clear_retry();
        assert!(!retry_exhausted("k:1", 8));
        clear_retry();
        // A failed read retries twice, then gives up with a notice naming the sender.
        assert_eq!(
            read_failed("k:1", 9, "a@example.org", "x".into()),
            Err("x".into())
        );
        assert_eq!(
            read_failed("k:1", 9, "a@example.org", "x".into()),
            Err("x".into())
        );
        let note = read_failed("k:1", 9, "a@example.org", "x".into()).unwrap();
        assert!(note.contains("a@example.org") && note.contains("skipped"));
        clear_retry();
    }

    type Reply = (Option<u32>, Option<&'static str>);

    fn hdr_of(r: &Reply) -> Option<&'static str> {
        r.1
    }

    #[test]
    fn reply_for_another_message_never_stands_in() {
        // A flags-only update with no UID, then one for another message, then the real one.
        let replies: Vec<Reply> = vec![
            (None, None),
            (Some(4), Some("other")),
            (Some(5), Some("real")),
        ];
        assert_eq!(pick_part(&replies, 5, |r| r.0, hdr_of), Part::Found("real"));
        // Only unrelated responses: the message is gone, not empty.
        assert_eq!(pick_part(&replies[..2], 5, |r| r.0, hdr_of), Part::Gone);
        // A response for this message without the part is a failed read.
        let bare: Vec<Reply> = vec![(Some(5), None)];
        assert_eq!(pick_part(&bare, 5, |r| r.0, hdr_of), Part::Missing);
    }

    #[test]
    fn plain_reply_is_picked() {
        let replies: Vec<Reply> = vec![(Some(5), None), (Some(5), Some("hdr"))];
        assert_eq!(pick_part(&replies, 5, |r| r.0, hdr_of), Part::Found("hdr"));
    }

    #[test]
    fn skip_notice_survives_quiet_polls() {
        let skipped = PollOutcome {
            notice: Some("skipped".into()),
            accepted: 0,
        };
        let n = carry_notice(None, skipped);
        let n = carry_notice(n, PollOutcome::default());
        assert_eq!(n.as_deref(), Some("skipped"));
        let ran = PollOutcome {
            notice: None,
            accepted: 1,
        };
        assert_eq!(carry_notice(n, ran), None);
    }

    #[test]
    fn local_part_matching_is_token_bounded() {
        assert!(local_part_token_match("mailer-daemon", "daemon"));
        assert!(!local_part_token_match("academon", "daemon"));
    }
}
