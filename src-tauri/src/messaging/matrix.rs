//! Matrix connector — Client-Server API /sync long-poll, no public endpoint.
//!
//! run(): long-polls `/_matrix/client/v3/sync` with a Bearer access token,
//! tracks `next_batch`, and emits new `m.room.message`/`m.text` events through
//! the shared accept()+emit() gate. The `next_batch` cursor is persisted via
//! super::save_cursor/load_cursor so syncing resumes across restarts. On a
//! fresh start (no saved cursor) the very first sync only records the cursor
//! (filtered to zero timeline events) so old history is never replayed.
//! A room counts as direct only while it has exactly two joined members.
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
    let client = super::transport::http_client(15)?;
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

/// True when the room has exactly two joined members (the bot and the
/// sender). Any lookup failure counts as "not direct".
async fn is_direct_room(client: &reqwest::Client, hs: &str, token: &str, room_id: &str) -> bool {
    let url = format!(
        "{hs}/_matrix/client/v3/rooms/{}/joined_members",
        enc_path(room_id)
    );
    let Ok(resp) = client.get(&url).bearer_auth(token).send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(v) = resp.json_capped::<Value>("joined_members").await else {
        return false;
    };
    v.get("joined")
        .and_then(Value::as_object)
        .is_some_and(|m| m.len() == 2)
}

/// Room gate for an allowed sender's message: `Some(is_direct)` when it may
/// reach the agent. The kind always comes from the membership lookup, so a
/// direct room where the bot was mentioned is still recorded as direct.
async fn gate_room(
    client: &reqwest::Client,
    hs: &str,
    token: &str,
    room_id: &str,
    fields: &Value,
    mentions_bot: bool,
) -> Option<bool> {
    let direct = is_direct_room(client, hs, token, room_id).await;
    super::room_passes(fields, direct, mentions_bot).then_some(direct)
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

    let client = match super::transport::http_client(40) {
        Ok(c) => c,
        Err(e) => {
            set_error("matrix", Some(e));
            return;
        }
    };

    // Filter that drops all timeline/state/account events so the first sync is
    // cheap and only yields a next_batch cursor — we never replay old history.
    let initial_filter = "%7B%22room%22%3A%7B%22timeline%22%3A%7B%22limit%22%3A0%7D%7D%7D";
    // Resume from a persisted cursor if one exists; only a fresh start (no saved
    // cursor) goes through the first-sync history-skip path below.
    let account = format!("{hs} {self_id}");
    let (mut since, mut untagged) = saved_position(&account);
    backoff.reset();

    loop {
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
                let Some(direct) = gate_room(
                    &client,
                    &hs,
                    &ctx.token,
                    room_id,
                    &ctx.fields,
                    m.mentions_bot,
                )
                .await
                else {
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

pub async fn send(token: &str, fields: &Value, target: &str, text: &str) -> Result<(), String> {
    if target.trim().is_empty() {
        return Err("no room id".into());
    }
    let hs = base(fields)?;
    let client = super::transport::http_client(30)?;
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

    /// A homeserver whose rooms have the given joined-member counts; any other
    /// room answers with an error.
    async fn homeserver() -> crate::net::test_support::FakeServer {
        use crate::net::test_support::{response, FakeServer};
        FakeServer::start(|req| {
            let members = |n: usize| {
                let joined: serde_json::Map<String, Value> =
                    (0..n).map(|i| (format!("@u{i}:hs"), json!({}))).collect();
                json!({ "joined": joined }).to_string().into_bytes()
            };
            let path = req.split_whitespace().nth(1).unwrap_or("");
            if path
                == format!(
                    "/_matrix/client/v3/rooms/{}/joined_members",
                    enc_path("!dm:hs")
                )
            {
                response("200 OK", &members(2))
            } else if path
                == format!(
                    "/_matrix/client/v3/rooms/{}/joined_members",
                    enc_path("!grp:hs")
                )
            {
                response("200 OK", &members(3))
            } else {
                response("500 Internal Server Error", b"{}")
            }
        })
        .await
    }

    #[tokio::test]
    async fn a_mentioned_direct_room_stays_direct_with_groups_on() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let c = crate::messaging::transport::http_client(10).unwrap();
        let on = json!({ "allow_groups": true });
        assert_eq!(
            gate_room(&c, &hs, "t", "!dm:hs", &on, true).await,
            Some(true)
        );
        assert_eq!(
            gate_room(&c, &hs, "t", "!dm:hs", &on, false).await,
            Some(true)
        );
        // The lookup ran for the mention too.
        assert_eq!(
            server
                .requests()
                .iter()
                .filter(|r| r.contains("/joined_members"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn group_rooms_need_the_opt_in_and_a_mention() {
        let server = homeserver().await;
        let hs = format!("http://127.0.0.1:{}", server.port);
        let c = crate::messaging::transport::http_client(10).unwrap();
        let on = json!({ "allow_groups": true });
        let off = json!({ "allow_groups": false });
        assert_eq!(
            gate_room(&c, &hs, "t", "!grp:hs", &on, true).await,
            Some(false)
        );
        assert_eq!(gate_room(&c, &hs, "t", "!grp:hs", &on, false).await, None);
        assert_eq!(gate_room(&c, &hs, "t", "!grp:hs", &off, true).await, None);
        assert_eq!(
            gate_room(&c, &hs, "t", "!dm:hs", &off, false).await,
            Some(true)
        );
        // A failed lookup counts as a group room.
        assert_eq!(
            gate_room(&c, &hs, "t", "!x:hs", &on, true).await,
            Some(false)
        );
        assert_eq!(gate_room(&c, &hs, "t", "!x:hs", &off, false).await, None);
    }
}
