//! Telegram connector — Bot API long-poll (getUpdates), no public endpoint.
//!
//! The bot token is part of every request URL, so every error goes through
//! `net_err` (URL dropped) and the status scrubber before it is shown.

use super::transport::CappedBody;
use super::{accept, chunk, emit, mentions_handle, net_err, room_allowed, set_error, GwCtx};
use serde_json::Value;

const MAX_CHARS: usize = 3800;

/// Identity of the bot behind a token.
struct Me {
    username: String,
}

async fn get_me(token: &str) -> Result<Me, String> {
    if token.trim().is_empty() {
        return Err("no token stored".into());
    }
    let client = super::transport::http_client(15)?;
    let v: Value = client
        .get(format!("https://api.telegram.org/bot{token}/getMe"))
        .send()
        .await
        .map_err(|e| net_err("getMe failed", e))?
        .json_capped("getMe decode failed")
        .await?;
    if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
        Ok(Me {
            username: v
                .pointer("/result/username")
                .and_then(|s| s.as_str())
                .unwrap_or("bot")
                .to_string(),
        })
    } else {
        Err(v
            .get("description")
            .and_then(|s| s.as_str())
            .unwrap_or("invalid token")
            .to_string())
    }
}

pub async fn validate(token: &str) -> Result<String, String> {
    get_me(token).await.map(|m| m.username)
}

/// What to do with one `message` update.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Incoming {
    pub chat: String,
    pub sender: String,
    pub name: String,
    pub text: String,
    pub is_direct: bool,
    pub mentions_bot: bool,
}

/// Read a message update, skipping bot, channel and inline-bot posts.
pub(crate) fn read_message(msg: &Value, bot_username: Option<&str>) -> Option<Incoming> {
    let text = msg.get("text").and_then(|s| s.as_str())?;
    if msg.pointer("/from/is_bot").and_then(Value::as_bool) == Some(true)
        || msg.get("sender_chat").is_some()
        || msg.get("via_bot").is_some()
    {
        return None;
    }
    let sender = msg
        .pointer("/from/id")
        .and_then(|n| n.as_i64())?
        .to_string();
    let chat = msg
        .pointer("/chat/id")
        .and_then(|n| n.as_i64())?
        .to_string();
    let is_direct = msg.pointer("/chat/type").and_then(|s| s.as_str()) == Some("private");
    let mentions_bot = bot_username.is_some_and(|u| mentions_handle(text, u));
    let name = msg
        .pointer("/from/first_name")
        .and_then(|s| s.as_str())
        .or_else(|| msg.pointer("/from/username").and_then(|s| s.as_str()))
        .unwrap_or("user")
        .to_string();
    Some(Incoming {
        chat,
        sender,
        name,
        text: text.to_string(),
        is_direct,
        mentions_bot,
    })
}

pub async fn run(ctx: GwCtx) {
    // None until getMe succeeds; group mentions need it.
    let mut bot_username: Option<String> = None;
    let client = match super::transport::http_client(40) {
        Ok(c) => c,
        Err(e) => {
            set_error("telegram", Some(e));
            return;
        }
    };
    let token = ctx.token.clone();
    let mut backoff = super::Backoff::new();
    // Update ids are per bot, so the saved offset is too. The bot id is the
    // part of the token before the colon.
    let account = token.split(':').next().unwrap_or_default().to_string();
    let mut offset: i64 = super::load_account_cursor("telegram", &account)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    loop {
        if bot_username.is_none() {
            if let Ok(me) = get_me(&token).await {
                super::set_username("telegram", Some(me.username.clone()));
                bot_username = Some(me.username);
            }
        }
        let url = format!(
            "https://api.telegram.org/bot{token}/getUpdates?timeout=25&offset={offset}&allowed_updates=%5B%22message%22%5D"
        );
        let v: Value = match client.get(&url).send().await {
            Ok(r) => match r.json_capped::<Value>("decode error").await {
                Ok(v) => v,
                Err(e) => {
                    set_error("telegram", Some(e));
                    backoff.sleep().await;
                    continue;
                }
            },
            Err(e) => {
                set_error("telegram", Some(net_err("poll error", e)));
                backoff.sleep().await;
                continue;
            }
        };
        if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
            set_error(
                "telegram",
                v.get("description")
                    .and_then(|s| s.as_str())
                    .map(String::from),
            );
            backoff.sleep().await;
            continue;
        }
        set_error("telegram", None);
        // A well-formed `ok:true` always carries `result`; if it's missing
        // (proxy/API quirk), back off instead of spinning the loop (review M3).
        let Some(updates) = v.get("result").and_then(|r| r.as_array()) else {
            backoff.sleep().await;
            continue;
        };
        backoff.reset();
        let offset_before = offset;
        for upd in updates {
            if let Some(uid) = upd.get("update_id").and_then(|n| n.as_i64()) {
                offset = uid + 1;
            }
            let Some(msg) = upd.get("message") else {
                continue;
            };
            let Some(m) = read_message(msg, bot_username.as_deref()) else {
                continue;
            };
            if !room_allowed(&ctx, m.is_direct, m.mentions_bot) {
                continue;
            }
            if !accept(&ctx, &m.sender) {
                continue;
            }
            emit(&ctx, &m.chat, &m.sender, &m.name, &m.text, m.is_direct);
        }
        if offset != offset_before {
            super::save_account_cursor("telegram", &account, &offset.to_string());
        }
    }
}

/// sendMessage body with link previews switched off.
pub(crate) fn send_payload(chat_id: i64, part: &str) -> Value {
    serde_json::json!({
        "chat_id": chat_id,
        "text": part,
        "link_preview_options": { "is_disabled": true },
    })
}

pub async fn send(token: &str, _fields: &Value, target: &str, text: &str) -> Result<(), String> {
    let chat_id: i64 = target.parse().map_err(|_| "bad chat id".to_string())?;
    let client = super::transport::http_client(40)?;
    let url = format!("https://api.telegram.org/bot{token}/sendMessage");
    for part in chunk(text, MAX_CHARS) {
        let resp = client
            .post(&url)
            .json(&send_payload(chat_id, &part))
            .send()
            .await
            .map_err(|e| net_err("sendMessage failed", e))?;
        if !resp.status().is_success() {
            let code = resp.status();
            let body: String = resp.error_text().await.chars().take(300).collect();
            return Err(format!("sendMessage {code}: {body}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn payload_disables_link_previews() {
        let p = send_payload(42, "hi");
        assert_eq!(
            p.pointer("/link_preview_options/is_disabled"),
            Some(&json!(true))
        );
    }

    #[test]
    fn private_chat_is_direct_and_groups_need_a_mention() {
        let dm = json!({ "text": "hello", "from": { "id": 7, "first_name": "A" }, "chat": { "id": 7, "type": "private" } });
        let m = read_message(&dm, Some("frogbot")).unwrap();
        assert!(m.is_direct);
        let grp = json!({ "text": "hello all", "from": { "id": 7 }, "chat": { "id": -100, "type": "supergroup" } });
        let g = read_message(&grp, Some("frogbot")).unwrap();
        assert!(!g.is_direct && !g.mentions_bot);
        let grp2 = json!({ "text": "@frogbot hi", "from": { "id": 7 }, "chat": { "id": -100, "type": "group" } });
        assert!(read_message(&grp2, Some("frogbot")).unwrap().mentions_bot);
        // Unknown bot name: a mention can't be confirmed.
        assert!(!read_message(&grp2, None).unwrap().mentions_bot);
    }

    #[test]
    fn bot_channel_and_inline_posts_are_ignored() {
        let bot = json!({ "text": "x", "from": { "id": 1, "is_bot": true }, "chat": { "id": 1, "type": "private" } });
        assert!(read_message(&bot, None).is_none());
        let chan = json!({ "text": "x", "from": { "id": 1 }, "sender_chat": { "id": -5 }, "chat": { "id": -5, "type": "supergroup" } });
        assert!(read_message(&chan, None).is_none());
        let via = json!({ "text": "x", "from": { "id": 1 }, "via_bot": { "id": 9 }, "chat": { "id": 1, "type": "private" } });
        assert!(read_message(&via, None).is_none());
    }

    #[test]
    fn network_errors_never_carry_the_token() {
        // reqwest appends "for url (...)"; the scrubber removes it, and the
        // token shape is masked even if a URL slipped through elsewhere.
        let s = super::super::scrub(
            "sendMessage failed: error sending request for url (https://api.telegram.org/bot123456:AAEabcdefghijklmnop/sendMessage)",
            &[],
        );
        assert!(!s.contains("AAEabcdefghijklmnop"), "{s}");
    }
}
