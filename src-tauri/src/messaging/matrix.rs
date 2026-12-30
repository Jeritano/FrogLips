//! Matrix connector — Client-Server API /sync long-poll, no public endpoint.
//!
//! run(): long-polls `/_matrix/client/v3/sync` with a Bearer access token,
//! tracks `next_batch`, and emits new `m.room.message`/`m.text` events through
//! the shared accept()+emit() gate. The `next_batch` cursor is persisted via
//! super::save_cursor/load_cursor so syncing resumes across restarts. On a
//! fresh start (no saved cursor) the very first sync only records the cursor
//! (filtered to zero timeline events) so old history is never replayed.
//! A room counts as direct only while it is a private chat of the bot and the
//! sender: invite-only, history not world-readable, and nobody else joined,
//! invited (by email too) or knocking. That is checked when a message arrives
//! and again before each reply to a message that came as direct.
//! send(): PUTs an `m.notice` (the bot message type other bots ignore) with a
//! unique transaction id.
//! validate(): `/account/whoami` -> the bot's user_id.

use super::transport::CappedBody;
use super::{accept, chunk, emit, net_err, now_unix, set_error, GwCtx};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_CHARS: usize = 60000;
static TXN: AtomicU64 = AtomicU64::new(0);

/// Percent-encode a single URL path segment (room ids contain `!`, `:`, `@`,
/// `$`, etc. — none of which are safe unencoded in a path component).
fn enc_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn base(fields: &Value) -> Result<String, String> {
    let hs = fields
        .get("homeserver")
        .and_then(|s| s.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "no homeserver configured".to_string())?;
    // Reject plaintext http:// to a non-localhost homeserver (review M7).
    super::normalize_base_url(hs)
}

pub async fn validate(token: &str, fields: &Value) -> Result<String, String> {
    if token.trim().is_empty() {
        return Err("no access token stored".into());
    }
    let hs = base(fields)?;
    let client = super::transport::server_client(&hs, 15).await?;
    let resp = client
        .get(format!("{hs}/_matrix/client/v3/account/whoami"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| net_err("whoami failed", e))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let v: Value = resp
            .json_capped::<Value>("error body")
            .await
            .unwrap_or(Value::Null);
        let msg = v
            .get("error")
            .and_then(|s| s.as_str())
            .map(String::from)
            .unwrap_or_else(|| format!("whoami {code}"));
        return Err(msg);
    }
    let v: Value = resp.json_capped("whoami decode").await?;
    v.get("user_id")
        .and_then(|s| s.as_str())
        .map(String::from)
        .ok_or_else(|| "whoami returned no user_id".to_string())
}

/// One homeserver session: the shared client, the base address and the token.
#[derive(Clone, Copy)]
struct Session<'a> {
    client: &'a reqwest::Client,
    hs: &'a str,
    token: &'a str,
}

/// The only join rule of a private room: nobody joins without an invite.
const PRIVATE_JOIN_RULE: &str = "invite";
/// History settings under which only members read a room (not world-readable).
const PRIVATE_HISTORY: &[&str] = &["invited", "joined", "shared"];

impl Session<'_> {
    async fn get_json(&self, url: &str, what: &'static str) -> Option<(u16, Value)> {
        let resp = self
            .client
            .get(url)
            .bearer_auth(self.token)
            .send()
            .await
            .ok()?;
        let status = resp.status().as_u16();
        let v = resp.json_capped::<Value>(what).await.ok()?;
        Some((status, v))
    }

    /// The room's join rule, when it can be read.
    async fn join_rule(&self, room_id: &str) -> Option<String> {
        let url = format!(
            "{}/_matrix/client/v3/rooms/{}/state/m.room.join_rules",
            self.hs,
            enc_path(room_id)
        );
        match self.get_json(&url, "room join rule").await? {
            (200, v) => v.get("join_rule").and_then(Value::as_str).map(String::from),
            _ => None,
        }
    }

    /// Every current state event of the room, in one answer.
    async fn room_state(&self, room_id: &str) -> Option<Value> {
        let url = format!(
            "{}/_matrix/client/v3/rooms/{}/state",
            self.hs,
            enc_path(room_id)
        );
        match self.get_json(&url, "room state").await? {
            (200, v) => Some(v),
            _ => None,
        }
    }

    /// True when the room is a private chat of `bot` and `sender` only, judged
    /// from one read of its whole state ([`private_pair`]). Any failed or
    /// unclear lookup counts as "not private".
    async fn is_private_pair(&self, room_id: &str, bot: Option<&str>, sender: &str) -> bool {
        let Some(bot) = bot.filter(|b| !b.is_empty() && *b != sender) else {
            return false;
        };
        // A room that is not invite-only is not private, which its join rule
        // shows without reading a large room's whole state.
        if self.join_rule(room_id).await.as_deref() != Some(PRIVATE_JOIN_RULE) {
            return false;
        }
        self.room_state(room_id)
            .await
            .is_some_and(|state| private_pair(&state, bot, sender))
    }
}

/// True for content that is an object with no fields.
fn is_empty_object(content: Option<&Value>) -> bool {
    content
        .and_then(Value::as_object)
        .is_some_and(|c| c.is_empty())
}

/// The string `name` of a state event's content.
fn content_str<'a>(content: Option<&'a Value>, name: &str) -> Option<&'a str> {
    content.and_then(|c| c.get(name)).and_then(Value::as_str)
}

/// True when a room's state events show a private chat of `bot` and `sender`:
/// the join rule is invite, the history is not world-readable, the room holds
/// no invite by email or other third-party id that was not revoked, and the
/// members besides those who left or were banned are exactly those two, both
/// joined. An invited or knocking person, or a state that cannot be read in
/// full, makes it false.
fn private_pair(state: &Value, bot: &str, sender: &str) -> bool {
    let Some(events) = state.as_array() else {
        return false;
    };
    let mut keys = std::collections::HashSet::new();
    let mut join_rule = None;
    let mut history = None;
    let mut present = std::collections::BTreeMap::new();
    for ev in events {
        let kind = ev.get("type").and_then(Value::as_str);
        let key = ev.get("state_key").and_then(Value::as_str);
        let (Some(kind), Some(key)) = (kind, key) else {
            return false;
        };
        // A room holds one event per type and key; a repeat is not readable.
        if !keys.insert((kind, key)) {
            return false;
        }
        let content = ev.get("content");
        match kind {
            "m.room.join_rules" if key.is_empty() => {
                join_rule = Some(content_str(content, "join_rule"));
            }
            "m.room.history_visibility" if key.is_empty() => {
                history = Some(content_str(content, "history_visibility"));
            }
            "m.room.member" => {
                let membership = content_str(content, "membership").unwrap_or("");
                if !matches!(membership, "leave" | "ban") {
                    present.insert(key, membership);
                }
            }
            // Until revoked (empty content), an invite lets its holder be
            // invited again, also after it was accepted and they left.
            "m.room.third_party_invite" if !is_empty_object(content) => return false,
            _ => {}
        }
    }
    // A room without a history setting is "shared" (the spec default).
    let history_private = history.is_none_or(|h| h.is_some_and(|h| PRIVATE_HISTORY.contains(&h)));
    join_rule == Some(Some(PRIVATE_JOIN_RULE))
        && history_private
        && present.len() == 2
        && present.get(bot) == Some(&"join")
        && present.get(sender) == Some(&"join")
}

/// Room gate for an allowed sender's message: `Some(is_direct)` when it may
/// reach the agent. The kind always comes from the room lookup, so a direct
/// room where the bot was mentioned is still recorded as direct.
async fn gate_room(
    s: Session<'_>,
    room_id: &str,
    fields: &Value,
    bot: Option<&str>,
    m: &Incoming,
) -> Option<bool> {
    let direct = s.is_private_pair(room_id, bot, &m.sender).await;
    super::room_passes(fields, direct, m.mentions_bot).then_some(direct)
}

/// The id the bot's own membership is checked under: the whoami answer, or
/// else the configured one.
fn bot_member<'a>(self_id: Option<&'a str>, configured: &'a str) -> Option<&'a str> {
    self_id.or((!configured.is_empty()).then_some(configured))
}

/// A room message that may reach the agent, before the room check.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Incoming {
    pub sender: String,
    pub body: String,
    pub mentions_bot: bool,
}

/// Read a timeline event: plain `m.text` messages only (no notices, edits or
/// the bot's own messages).
pub(crate) fn read_event(ev: &Value, self_id: Option<&str>, bot_id: &str) -> Option<Incoming> {
    if ev.get("type").and_then(|s| s.as_str()) != Some("m.room.message") {
        return None;
    }
    if ev.pointer("/content/msgtype").and_then(|s| s.as_str()) != Some("m.text") {
        return None;
    }
    if ev
        .pointer("/content/m.relates_to/rel_type")
        .and_then(|s| s.as_str())
        == Some("m.replace")
    {
        return None;
    }
    let sender = ev.get("sender").and_then(|s| s.as_str())?;
    // Suppress the bot's own messages (echo loop, review H1): prefer the
    // authoritative whoami id, fall back to the configured one.
    if self_id == Some(sender) || (!bot_id.is_empty() && sender == bot_id) {
        return None;
    }
    let body = ev.pointer("/content/body").and_then(|s| s.as_str())?;
    let me = self_id.unwrap_or("");
    let mentions_bot = !me.is_empty()
        && (ev
            .pointer("/content/m.mentions/user_ids")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|u| u.as_str() == Some(me)))
            || body.contains(me));
    Some(Incoming {
        sender: sender.to_string(),
        body: body.to_string(),
        mentions_bot,
    })
}

/// The saved sync position for `account`, and whether it was saved without
/// naming its account (tried once, and dropped if the server rejects it).
fn saved_position(account: &str) -> (Option<String>, bool) {
    match super::load_cursor("matrix") {
        Some(c) if !c.contains('\n') => (Some(c), true),
        _ => (super::load_account_cursor("matrix", account), false),
    }
}

pub async fn run(ctx: GwCtx) {
    let hs = match base(&ctx.fields) {
        Ok(h) => h,
        Err(e) => {
            set_error("matrix", Some(e));
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            }
        }
    };
    // Authoritative self-id from /account/whoami — used to suppress the bot's
    // own messages so it can't get into an echo loop (review H1). This is the
    // reliable source, and group mentions and the saved sync position need it,
    // so syncing waits for it.
    let mut backoff = super::Backoff::new();
    let self_id = loop {
        match validate(&ctx.token, &ctx.fields).await {
            Ok(uid) => break uid,
            Err(e) => {
                set_error("matrix", Some(e));
                backoff.sleep().await;
            }
        }
    };
    super::set_username("matrix", Some(self_id.clone()));
    let bot_id = ctx
        .fields
        .get("bot_user_id")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();

    // Filter that drops all timeline/state/account events so the first sync is
    // cheap and only yields a next_batch cursor — we never replay old history.
    let initial_filter = "%7B%22room%22%3A%7B%22timeline%22%3A%7B%22limit%22%3A0%7D%7D%7D";
    // Resume from a persisted cursor if one exists; only a fresh start (no saved
    // cursor) goes through the first-sync history-skip path below.
    let account = format!("{hs} {self_id}");
    let (mut since, mut untagged) = saved_position(&account);
    backoff.reset();

    loop {
        // Whatever takes the homeserver's address on this Mac is checked
        // before each sync carries the token.
        let client = match super::transport::server_client(&hs, 40).await {
            Ok(c) => c,
            Err(e) => {
                set_error("matrix", Some(e));
                backoff.sleep().await;
                continue;
            }
        };
        let url = match &since {
            Some(tok) => format!(
                "{hs}/_matrix/client/v3/sync?timeout=25000&since={}",
                enc_path(tok)
            ),
            None => format!("{hs}/_matrix/client/v3/sync?timeout=0&filter={initial_filter}"),
        };
        let resp = match client.get(&url).bearer_auth(&ctx.token).send().await {
            Ok(r) => r,
            Err(e) => {
                set_error("matrix", Some(net_err("sync error", e)));
                backoff.sleep().await;
                continue;
            }
        };
        if !resp.status().is_success() {
            let code = resp.status();
            let body: String = resp.error_text().await.chars().take(300).collect();
            set_error("matrix", Some(format!("sync {code}: {body}")));
            // A position saved without its account may be another account's.
            if untagged && code.as_u16() == 400 {
                since = None;
                untagged = false;
            }
            backoff.sleep().await;
            continue;
        }
        let v: Value = match resp.json_capped::<Value>("decode error").await {
            Ok(v) => v,
            Err(e) => {
                set_error("matrix", Some(e));
                backoff.sleep().await;
                continue;
            }
        };
        set_error("matrix", None);
        backoff.reset();
        untagged = false;

        let next_batch = v
            .get("next_batch")
            .and_then(|s| s.as_str())
            .map(String::from);

        // No cursor to advance — a `timeout=0` initial sync would otherwise
        // re-issue instantly in a tight loop (review M4). Back off and retry.
        let Some(nb) = next_batch else {
            backoff.sleep().await;
            continue;
        };

        // First sync (no saved cursor) only records the cursor; skip processing.
        // When resuming from a persisted cursor `since` is already Some, so
        // `first` is false and we process this sync normally.
        let first = since.is_none();
        super::save_account_cursor("matrix", &account, &nb);
        since = Some(nb);
        if first {
            continue;
        }

        let Some(rooms) = v.pointer("/rooms/join").and_then(|r| r.as_object()) else {
            continue;
        };
        for (room_id, room) in rooms {
            let Some(events) = room.pointer("/timeline/events").and_then(|e| e.as_array()) else {
                continue;
            };
            for ev in events {
                let Some(m) = read_event(ev, Some(&self_id), &bot_id) else {
                    continue;
                };
                // Strangers are dropped before any membership lookup.
                if !ctx.allowed.contains(&m.sender) {
                    super::bump_blocked("matrix");
                    continue;
                }
                let session = Session {
                    client: &client,
                    hs: &hs,
                    token: &ctx.token,
                };
                let bot = Some(self_id.as_str());
                let Some(direct) = gate_room(session, room_id, &ctx.fields, bot, &m).await else {
                    super::bump_blocked(&ctx.channel);
                    continue;
                };
                if !accept(&ctx, &m.sender) {
                    continue;
                }
                emit(&ctx, room_id, &m.sender, &m.sender, &m.body, direct);
            }
        }
    }
}

/// Reply body: `m.notice`, which bots (including this one) never answer. An
/// empty `m.mentions` mentions nobody, and `@room` in the text is broken.
pub(crate) fn send_payload(part: &str) -> Value {
    serde_json::json!({
        "msgtype": "m.notice",
        "body": super::defang::break_room_mentions(part),
        "m.mentions": {},
    })
}

/// Why a reply to a direct conversation is not posted once its room stopped
/// being a private chat of the bot and that person.
const NO_LONGER_PRIVATE: &str = "the reply was not sent: this Matrix room is not, or \
     could not be confirmed as, a private chat of the bot and the sender (someone else \
     joined, was invited or asked to join, the room holds an email invite that was not \
     revoked, even one already accepted, or the room is public or world-readable). Write \
     to the bot in a new private room to which only the bot was invited, or turn on group \
     answers and @mention it";

/// Post `text` to room `target`. With `private_with`, the reply answers a
/// direct message from that person, and nothing is posted unless the room is
/// still a private chat of the bot and them.
pub async fn send(
    token: &str,
    fields: &Value,
    target: &str,
    text: &str,
    private_with: Option<&str>,
) -> Result<(), String> {
    if target.trim().is_empty() {
        return Err("no room id".into());
    }
    let hs = base(fields)?;
    let client = super::transport::server_client(&hs, 30).await?;
    if let Some(sender) = private_with {
        let session = Session {
            client: &client,
            hs: &hs,
            token,
        };
        let self_id = validate(token, fields).await.ok();
        let configured = fields
            .get("bot_user_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let bot = bot_member(self_id.as_deref(), configured);
        if !session.is_private_pair(target, bot, sender).await {
            return Err(NO_LONGER_PRIVATE.into());
        }
    }
    let room = enc_path(target);
    for part in chunk(text, MAX_CHARS) {
        let txn = format!(
            "froglips{}{}",
            now_unix(),
            TXN.fetch_add(1, Ordering::Relaxed)
        );
        let url = format!(
            "{hs}/_matrix/client/v3/rooms/{room}/send/m.room.message/{}",
            enc_path(&txn)
        );
        let resp = client
            .put(&url)
            .bearer_auth(token)
            .json(&send_payload(&part))
            .send()
            .await
            .map_err(|e| net_err("send failed", e))?;
        if !resp.status().is_success() {
            let code = resp.status();
            let body: String = resp.error_text().await.chars().take(300).collect();
            return Err(format!("send {code}: {body}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_sync_position_belongs_to_one_account() {
        super::super::save_account_cursor("matrix", "hs @a:hs", "s1");
        assert_eq!(saved_position("hs @a:hs"), (Some("s1".into()), false));
        assert_eq!(saved_position("hs @b:hs"), (None, false));
        super::super::save_cursor("matrix", "s0");
        assert_eq!(saved_position("hs @b:hs"), (Some("s0".into()), true));
        // Telegram reads only an offset saved for the same bot.
        super::super::save_cursor("matrix", "42");
        assert_eq!(super::super::load_account_cursor("matrix", "1"), None);
    }

    #[test]
    fn replies_are_notices() {
        assert_eq!(send_payload("hi")["msgtype"], json!("m.notice"));
        assert_eq!(send_payload("hi")["body"], json!("hi"));
    }

    #[test]
    fn replies_mention_nobody() {
        let p = send_payload("@room wake up");
        assert_eq!(p["m.mentions"], json!({}));
        assert!(!p["body"].as_str().unwrap().contains("@room"));
    }

    #[test]
    fn notices_edits_and_own_messages_are_ignored() {
        let notice = json!({ "type": "m.room.message", "sender": "@a:hs", "content": { "msgtype": "m.notice", "body": "x" } });
        assert!(read_event(&notice, Some("@bot:hs"), "").is_none());
        let edit = json!({ "type": "m.room.message", "sender": "@a:hs",
            "content": { "msgtype": "m.text", "body": "* x", "m.relates_to": { "rel_type": "m.replace" } } });
        assert!(read_event(&edit, Some("@bot:hs"), "").is_none());
        let own = json!({ "type": "m.room.message", "sender": "@bot:hs", "content": { "msgtype": "m.text", "body": "x" } });
        assert!(read_event(&own, Some("@bot:hs"), "").is_none());
    }

    #[test]
    fn mentions_use_the_bot_id() {
        let plain = json!({ "type": "m.room.message", "sender": "@a:hs", "content": { "msgtype": "m.text", "body": "hi" } });
        assert!(
            !read_event(&plain, Some("@bot:hs"), "")
                .unwrap()
                .mentions_bot
        );
        let tagged = json!({ "type": "m.room.message", "sender": "@a:hs",
            "content": { "msgtype": "m.text", "body": "bot: hi", "m.mentions": { "user_ids": ["@bot:hs"] } } });
        assert!(
            read_event(&tagged, Some("@bot:hs"), "")
                .unwrap()
                .mentions_bot
        );
        // Without a known self id no mention can be confirmed.
        assert!(!read_event(&tagged, None, "").unwrap().mentions_bot);
    }

    const BOT: &str = "@bot:hs";
    const ALICE: &str = "@alice:hs";
    const PAIR: &[(&str, &str)] = &[(BOT, "join"), (ALICE, "join")];
    /// The content of a pending invite by email.
    const EMAIL_INVITE: &str = r#"{"display_name":"x...@example.org","public_key":"k"}"#;

    fn state_event(kind: &str, key: &str, content: Value) -> Value {
        json!({ "type": kind, "state_key": key, "sender": BOT, "content": content })
    }

    /// The state events of a room. `None` leaves that event out.
    fn room_state(
        join_rule: Option<&str>,
        history: Option<&str>,
        members: &[(&str, &str)],
        third_party: Option<&str>,
    ) -> Value {
        let mut events = vec![state_event("m.room.create", "", json!({ "creator": BOT }))];
        if let Some(rule) = join_rule {
            events.push(state_event(
                "m.room.join_rules",
                "",
                json!({ "join_rule": rule }),
            ));
        }
        if let Some(h) = history {
            events.push(state_event(
                "m.room.history_visibility",
                "",
                json!({ "history_visibility": h }),
            ));
        }
        for (user, membership) in members {
            events.push(state_event(
                "m.room.member",
                user,
                json!({ "membership": membership }),
            ));
        }
        if let Some(content) = third_party {
            let content: Value = serde_json::from_str(content).unwrap();
            events.push(state_event("m.room.third_party_invite", "tok", content));
        }
        Value::Array(events)
    }

    fn with_members(list: &[(&str, &str)]) -> Value {
        room_state(Some("invite"), Some("shared"), list, None)
    }

    fn push(state: &mut Value, ev: Value) {
        state.as_array_mut().unwrap().push(ev);
    }

    #[test]
    fn only_the_bot_and_the_sender_make_a_private_pair() {
        assert!(private_pair(&with_members(PAIR), BOT, ALICE));
        // People who left or were banned read nothing new.
        let left = with_members(&[
            (BOT, "join"),
            (ALICE, "join"),
            ("@x:hs", "leave"),
            ("@y:hs", "ban"),
        ]);
        assert!(private_pair(&left, BOT, ALICE));
        // A pending invite, a knock or a third member makes it a group.
        for extra in ["invite", "knock", "join", ""] {
            let m = with_members(&[(BOT, "join"), (ALICE, "join"), ("@x:hs", extra)]);
            assert!(!private_pair(&m, BOT, ALICE), "{extra:?}");
        }
        // Both must have joined, and nobody stands in for either of them.
        let invited = with_members(&[(BOT, "join"), (ALICE, "invite")]);
        assert!(!private_pair(&invited, BOT, ALICE));
        let other = with_members(&[(BOT, "join"), ("@x:hs", "join")]);
        assert!(!private_pair(&other, BOT, ALICE));
        assert!(!private_pair(&with_members(&[(ALICE, "join")]), BOT, ALICE));
        // An answer that cannot be read is not private.
        assert!(!private_pair(&json!({}), BOT, ALICE));
        let mut no_key = with_members(PAIR);
        push(
            &mut no_key,
            json!({ "type": "m.room.member", "content": { "membership": "join" } }),
        );
        assert!(!private_pair(&no_key, BOT, ALICE));
        let mut no_type = with_members(PAIR);
        push(&mut no_type, json!({ "state_key": "", "content": {} }));
        assert!(!private_pair(&no_type, BOT, ALICE));
        // The same state event twice is not a readable state.
        let mut twice = with_members(PAIR);
        push(
            &mut twice,
            state_event("m.room.member", "@x:hs", json!({ "membership": "leave" })),
        );
        push(
            &mut twice,
            state_event("m.room.member", "@x:hs", json!({ "membership": "invite" })),
        );
        assert!(!private_pair(&twice, BOT, ALICE));
    }

    #[test]
    fn a_pending_email_invite_makes_a_room_a_group() {
        let shared = Some("shared");
        let invite = Some("invite");
        let pending = room_state(invite, shared, PAIR, Some(EMAIL_INVITE));
        assert!(!private_pair(&pending, BOT, ALICE));
        // An invite that was revoked has empty content.
        let revoked = room_state(invite, shared, PAIR, Some("{}"));
        assert!(private_pair(&revoked, BOT, ALICE));
        // Content that cannot be read counts as pending.
        for content in ["null", "[]", r#""x""#] {
            let odd = room_state(invite, shared, PAIR, Some(content));
            assert!(!private_pair(&odd, BOT, ALICE), "{content}");
        }
        let mut no_content = room_state(invite, shared, PAIR, None);
        push(
            &mut no_content,
            json!({ "type": "m.room.third_party_invite", "state_key": "t2" }),
        );
        assert!(!private_pair(&no_content, BOT, ALICE));
    }

    #[test]
    fn an_accepted_email_invite_counts_until_it_is_revoked() {
        const GUEST: &str = "@guest:hs";
        let signed = json!({ "mxid": GUEST, "token": "tok", "signatures": {} });
        let used = |membership: &str| json!({ "membership": membership, "third_party_invite": { "signed": signed } });
        let room_with = |guest: Value, invite: &str| {
            let mut s = room_state(Some("invite"), Some("shared"), PAIR, Some(invite));
            push(&mut s, state_event("m.room.member", GUEST, guest));
            s
        };
        // The used token still lets that person be invited again, so neither
        // a guest who left (whatever their leave event holds) nor one who is
        // still there leaves a private room behind.
        for guest in [
            json!({ "membership": "leave" }),
            used("leave"),
            used("invite"),
            json!({ "membership": "join" }),
        ] {
            assert!(
                !private_pair(&room_with(guest.clone(), EMAIL_INVITE), BOT, ALICE),
                "{guest}"
            );
        }
        // Revoked after the guest left, the room is private again.
        let revoked = room_with(json!({ "membership": "leave" }), "{}");
        assert!(private_pair(&revoked, BOT, ALICE));
        // The refusal says an accepted email invite counts and what to do.
        assert!(NO_LONGER_PRIVATE.contains("even one already accepted"));
        assert!(NO_LONGER_PRIVATE.contains("new private room"));
        assert!(!NO_LONGER_PRIVATE.contains("pending invites"));
    }

    #[test]
    fn the_join_rule_and_history_come_from_the_room_itself() {
        // No join rule, or another one, is not private.
        assert!(!private_pair(
            &room_state(None, None, PAIR, None),
            BOT,
            ALICE
        ));
        for rule in ["public", "knock", "restricted", "knock_restricted", ""] {
            let s = room_state(Some(rule), None, PAIR, None);
            assert!(!private_pair(&s, BOT, ALICE), "{rule}");
        }
        // A join-rules event under another state key is not the room's rule.
        let mut aside = room_state(Some("public"), None, PAIR, None);
        push(
            &mut aside,
            state_event("m.room.join_rules", "x", json!({ "join_rule": "invite" })),
        );
        assert!(!private_pair(&aside, BOT, ALICE));
        // History: absent reads as shared; world-readable or unreadable is not private.
        for h in [None, Some("shared"), Some("joined"), Some("invited")] {
            assert!(
                private_pair(&room_state(Some("invite"), h, PAIR, None), BOT, ALICE),
                "{h:?}"
            );
        }
        let readable = room_state(Some("invite"), Some("world_readable"), PAIR, None);
        assert!(!private_pair(&readable, BOT, ALICE));
        let mut odd = room_state(Some("invite"), None, PAIR, None);
        push(
            &mut odd,
            state_event(
                "m.room.history_visibility",
                "",
                json!({ "history_visibility": 1 }),
            ),
        );
        assert!(!private_pair(&odd, BOT, ALICE));
    }

    /// A room of the fake homeserver. `None` means the room has no such state.
    struct Room {
        id: &'static str,
        join_rule: Option<&'static str>,
        history: Option<&'static str>,
        members: &'static [(&'static str, &'static str)],
        third_party: Option<&'static str>,
    }

    const fn room(
        id: &'static str,
        join_rule: Option<&'static str>,
        history: Option<&'static str>,
        members: &'static [(&'static str, &'static str)],
    ) -> Room {
        Room {
            id,
            join_rule,
            history,
            members,
            third_party: None,
        }
    }

    const INVITE: Option<&str> = Some("invite");
    const SHARED: Option<&str> = Some("shared");

    const ROOMS: &[Room] = &[
        room("!dm:hs", INVITE, SHARED, PAIR),
        room("!nohistory:hs", INVITE, None, PAIR),
        room("!joinedonly:hs", INVITE, Some("joined"), PAIR),
        Room {
            third_party: Some("{}"),
            ..room("!revoked:hs", INVITE, SHARED, PAIR)
        },
        room(
            "!pending:hs",
            INVITE,
            SHARED,
            &[(BOT, "join"), (ALICE, "join"), ("@x:hs", "invite")],
        ),
        Room {
            third_party: Some(EMAIL_INVITE),
            ..room("!emailinvite:hs", INVITE, SHARED, PAIR)
        },
        room("!public:hs", Some("public"), SHARED, PAIR),
        room("!knock:hs", Some("knock"), SHARED, PAIR),
        room("!restricted:hs", Some("restricted"), SHARED, PAIR),
        room("!norule:hs", None, SHARED, PAIR),
        room("!readable:hs", INVITE, Some("world_readable"), PAIR),
        room(
            "!grp:hs",
            INVITE,
            SHARED,
            &[(BOT, "join"), (ALICE, "join"), ("@x:hs", "join")],
        ),
    ];

    const PRIVATE_ROOMS: &[&str] = &["!dm:hs", "!nohistory:hs", "!joinedonly:hs", "!revoked:hs"];
    const NOT_PRIVATE: &[&str] = &[
        "!pending:hs",
        "!emailinvite:hs",
        "!public:hs",
        "!knock:hs",
        "!restricted:hs",
        "!norule:hs",
        "!readable:hs",
        "!grp:hs",
        "!unknown:hs",
    ];

    /// The fake homeserver's answer. whoami fails for the token "down".
    fn homeserver_reply(req: &str) -> Vec<u8> {
        use crate::net::test_support::response;
        let ok = |v: Value| response("200 OK", v.to_string().as_bytes());
        let path = req.split_whitespace().nth(1).unwrap_or("");
        if path == "/_matrix/client/v3/account/whoami" && !req.contains("Bearer down") {
            return ok(json!({ "user_id": BOT }));
        }
        for r in ROOMS {
            let prefix = format!("/_matrix/client/v3/rooms/{}", enc_path(r.id));
            let Some(rest) = path.strip_prefix(&prefix) else {
                continue;
            };
            return match rest {
                "/state" => ok(room_state(r.join_rule, r.history, r.members, r.third_party)),
                "/state/m.room.join_rules" => match r.join_rule {
                    Some(rule) => ok(json!({ "join_rule": rule })),
                    None => response("404 Not Found", br#"{"errcode":"M_NOT_FOUND"}"#),
                },
                _ if rest.starts_with("/send/m.room.message/") => ok(json!({ "event_id": "$e" })),
                _ => response("500 Internal Server Error", b"{}"),
            };
        }
        response("403 Forbidden", br#"{"errcode":"M_FORBIDDEN"}"#)
    }

    /// The fake homeserver, taken to pass the check of who listens on its
    /// port while it lives.
    struct Homeserver {
        server: crate::net::test_support::FakeServer,
        _here: crate::listener::test_support::StandIn,
    }

    impl std::ops::Deref for Homeserver {
        type Target = crate::net::test_support::FakeServer;
        fn deref(&self) -> &Self::Target {
            &self.server
        }
    }

    async fn homeserver() -> Homeserver {
        let server = crate::net::test_support::FakeServer::start(homeserver_reply).await;
        let _here = crate::listener::test_support::stand_in(server.port);
        Homeserver { server, _here }
    }

    /// Requests the fake homeserver got for room state.
    fn state_reads(server: &crate::net::test_support::FakeServer) -> usize {
        server
            .requests()
            .iter()
            .filter(|r| r.contains("/state HTTP/1.1"))
            .count()
    }

    fn incoming(mentions_bot: bool) -> Incoming {
        Incoming {
            sender: ALICE.to_string(),
            body: "hi".to_string(),
            mentions_bot,
        }
    }

    #[tokio::test]
    async fn only_private_two_person_rooms_count_as_direct() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let c = crate::messaging::transport::http_client(10).unwrap();
        let s = Session {
            client: &c,
            hs: &hs,
            token: "t",
        };
        for room in PRIVATE_ROOMS {
            assert!(s.is_private_pair(room, Some(BOT), ALICE).await, "{room}");
        }
        // Each check decides from one read of the whole room state, pending
        // email invites included, after a look at the join rule.
        assert_eq!(server.requests().len(), 2 * PRIVATE_ROOMS.len());
        assert_eq!(state_reads(&server), PRIVATE_ROOMS.len());
        for room in NOT_PRIVATE {
            assert!(!s.is_private_pair(room, Some(BOT), ALICE).await, "{room}");
        }
        // A room that is not invite-only is not read in full.
        let before = state_reads(&server);
        for room in ["!public:hs", "!knock:hs", "!restricted:hs", "!norule:hs"] {
            assert!(!s.is_private_pair(room, Some(BOT), ALICE).await, "{room}");
        }
        assert_eq!(state_reads(&server), before);
        // Without the bot's own id, or with a wrong one, nothing is private.
        assert!(!s.is_private_pair("!dm:hs", None, ALICE).await);
        assert!(!s.is_private_pair("!dm:hs", Some(""), ALICE).await);
        assert!(!s.is_private_pair("!dm:hs", Some(ALICE), ALICE).await);
        assert!(!s.is_private_pair("!dm:hs", Some("@other:hs"), ALICE).await);
        assert_eq!(bot_member(Some(BOT), "@cfg:hs"), Some(BOT));
        assert_eq!(bot_member(None, "@cfg:hs"), Some("@cfg:hs"));
        assert_eq!(bot_member(None, ""), None);
    }

    #[tokio::test]
    async fn a_mentioned_direct_room_stays_direct_with_groups_on() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let c = crate::messaging::transport::http_client(10).unwrap();
        let s = Session {
            client: &c,
            hs: &hs,
            token: "t",
        };
        let on = json!({ "allow_groups": true });
        let bot = Some(BOT);
        assert_eq!(
            gate_room(s, "!dm:hs", &on, bot, &incoming(true)).await,
            Some(true)
        );
        assert_eq!(
            gate_room(s, "!dm:hs", &on, bot, &incoming(false)).await,
            Some(true)
        );
        // The lookup ran for the mention too.
        assert_eq!(state_reads(&server), 2);
    }

    #[tokio::test]
    async fn group_rooms_need_the_opt_in_and_a_mention() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let c = crate::messaging::transport::http_client(10).unwrap();
        let s = Session {
            client: &c,
            hs: &hs,
            token: "t",
        };
        let on = json!({ "allow_groups": true });
        let off = json!({ "allow_groups": false });
        let bot = Some(BOT);
        // Pending invites, public or world-readable rooms and failed lookups
        // are groups, like a room with a third member.
        for room in NOT_PRIVATE {
            assert_eq!(
                gate_room(s, room, &on, bot, &incoming(true)).await,
                Some(false),
                "{room}"
            );
            assert_eq!(
                gate_room(s, room, &on, bot, &incoming(false)).await,
                None,
                "{room}"
            );
            assert_eq!(
                gate_room(s, room, &off, bot, &incoming(true)).await,
                None,
                "{room}"
            );
            assert_eq!(
                gate_room(s, room, &off, bot, &incoming(false)).await,
                None,
                "{room}"
            );
        }
        assert_eq!(
            gate_room(s, "!dm:hs", &off, bot, &incoming(false)).await,
            Some(true)
        );
        // Without a known bot id no room is direct.
        assert_eq!(
            gate_room(s, "!dm:hs", &off, None, &incoming(false)).await,
            None
        );
    }

    #[tokio::test]
    async fn a_direct_reply_is_posted_only_while_the_room_stays_private() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let fields = json!({ "homeserver": hs });
        let puts = || {
            server
                .requests()
                .iter()
                .filter(|r| r.starts_with("PUT "))
                .count()
        };
        send("t", &fields, "!dm:hs", "answer", Some(ALICE))
            .await
            .unwrap();
        assert_eq!(puts(), 1);
        for room in NOT_PRIVATE {
            let e = send("t", &fields, room, "answer", Some(ALICE))
                .await
                .unwrap_err();
            assert_eq!(e, NO_LONGER_PRIVATE, "{room}");
        }
        assert_eq!(puts(), 1, "nothing went to a room that is not private");
        // When whoami does not answer, the configured bot id is used, and
        // without one nothing is posted.
        let with_id = json!({ "homeserver": hs, "bot_user_id": BOT });
        send("down", &with_id, "!dm:hs", "answer", Some(ALICE))
            .await
            .unwrap();
        assert_eq!(puts(), 2);
        let e = send("down", &fields, "!dm:hs", "answer", Some(ALICE))
            .await
            .unwrap_err();
        assert_eq!(e, NO_LONGER_PRIVATE);
        // A group conversation was already held to the group rules.
        send("t", &fields, "!grp:hs", "answer", None).await.unwrap();
        assert_eq!(puts(), 3);
    }

    /// Settings of an enabled Matrix channel on the fake homeserver.
    fn channel(hs: &str, groups: bool) -> Value {
        json!({ "enabled": true, "homeserver": hs, "allow_groups": groups })
    }

    #[tokio::test]
    async fn a_reply_is_held_to_the_kind_of_the_message_it_answers() {
        use crate::messaging::{deliver, note_opened, now_unix, seen_key, tests::reply, REG};
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let allowed: std::collections::HashSet<String> = [ALICE.to_string()].into();
        let puts = || {
            server
                .requests()
                .iter()
                .filter(|r| r.starts_with("PUT "))
                .count()
        };
        // A room that has stopped being private: a direct message came while
        // it was, then a group message that mentions the bot.
        let room = "!grp:hs";
        let (direct, group) = {
            let mut r = REG.lock();
            let now = now_unix();
            let d = note_opened(&mut r, seen_key("matrix", room, ALICE), now, true);
            let g = note_opened(&mut r, seen_key("matrix", room, ALICE), now, false);
            (d, g)
        };
        let on = channel(&hs, true);
        let off = channel(&hs, false);
        let e = deliver(&reply("matrix", room, ALICE, &direct), "t", &allowed, &on)
            .await
            .unwrap_err();
        assert_eq!(e, NO_LONGER_PRIVATE);
        assert_eq!(puts(), 0, "the direct message's answer stayed unsent");
        deliver(&reply("matrix", room, ALICE, &group), "t", &allowed, &on)
            .await
            .unwrap();
        assert_eq!(puts(), 1);
        let e = deliver(&reply("matrix", room, ALICE, &group), "t", &allowed, &off)
            .await
            .unwrap_err();
        assert!(e.contains("group"), "{e}");
        assert_eq!(puts(), 1);
        // A direct message in a room that is still private is answered.
        let dm = note_opened(
            &mut REG.lock(),
            seen_key("matrix", "!dm:hs", ALICE),
            now_unix(),
            true,
        );
        deliver(&reply("matrix", "!dm:hs", ALICE, &dm), "t", &allowed, &off)
            .await
            .unwrap();
        assert_eq!(puts(), 2);
        // Each direct reply read the room again; the group one did not.
        assert_eq!(state_reads(&server), 2);
        let mut r = REG.lock();
        for id in [direct, group, dm] {
            r.open.remove(&id);
        }
    }

    #[tokio::test]
    async fn a_reply_to_a_direct_message_is_refused_once_an_email_invite_is_pending() {
        use crate::messaging::{deliver, note_opened, now_unix, seen_key, tests::reply, REG};
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let allowed: std::collections::HashSet<String> = [ALICE.to_string()].into();
        let room = "!emailinvite:hs";
        let id = note_opened(
            &mut REG.lock(),
            seen_key("matrix", room, ALICE),
            now_unix(),
            true,
        );
        let e = deliver(
            &reply("matrix", room, ALICE, &id),
            "t",
            &allowed,
            &channel(&hs, false),
        )
        .await
        .unwrap_err();
        assert_eq!(e, NO_LONGER_PRIVATE);
        assert!(!server.requests().iter().any(|r| r.starts_with("PUT ")));
        REG.lock().open.remove(&id);
    }

    #[tokio::test]
    async fn a_homeserver_cannot_redirect_the_connector_elsewhere() {
        use crate::net::test_support::{response, FakeServer};
        let inside = FakeServer::start(|_| response("200 OK", b"{}")).await;
        let to = format!("http://127.0.0.1:{}/", inside.port);
        let server =
            FakeServer::start(move |_| response(&format!("302 Found\r\nLocation: {to}"), b""))
                .await;
        let fields = json!({ "homeserver": format!("http://127.0.0.1:{}", server.port) });
        let _here = crate::listener::test_support::stand_in(server.port);
        let e = validate("t", &fields).await.unwrap_err();
        assert!(
            e.contains(crate::messaging::transport::REDIRECT_REFUSED),
            "{e}"
        );
        let e = send("t", &fields, "!dm:hs", "answer", None)
            .await
            .unwrap_err();
        assert!(
            e.contains(crate::messaging::transport::REDIRECT_REFUSED),
            "{e}"
        );
        assert!(inside.requests().is_empty());
    }
}
