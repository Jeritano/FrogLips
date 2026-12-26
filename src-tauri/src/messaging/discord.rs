//! Discord connector — Gateway WebSocket (gateway intents) + REST send.

use super::transport::CappedBody;
use super::{
    accept, chunk, emit, groups_allowed, net_err, room_allowed, set_error, set_username, GwCtx,
};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;
use tokio_tungstenite::tungstenite::Message;

const MAX_CHARS: usize = 1900;
const API: &str = "https://discord.com/api/v10";
/// Discord asks API clients to identify as `DiscordBot (url, version)`.
const UA: &str = "DiscordBot (https://discord.com/developers/docs, 1.0)";
const GUILD_MESSAGES: u64 = 512;
const DIRECT_MESSAGES: u64 = 4096;
const MESSAGE_CONTENT: u64 = 32768;
/// Message flag that suppresses link embeds.
const SUPPRESS_EMBEDS: u64 = 1 << 2;

/// Gateway intents: server channels are subscribed only when groups are on.
fn intents(groups: bool) -> u64 {
    let base = DIRECT_MESSAGES | MESSAGE_CONTENT;
    if groups {
        base | GUILD_MESSAGES
    } else {
        base
    }
}

fn client(timeout: u64) -> Result<reqwest::Client, String> {
    super::transport::http_client_with(timeout, Some(UA))
}

/// The bot's own (id, username).
async fn fetch_me(token: &str) -> Result<(String, String), String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("no token stored".into());
    }
    let resp = client(15)?
        .get(format!("{API}/users/@me"))
        .header("Authorization", format!("Bot {token}"))
        .send()
        .await
        .map_err(|e| net_err("users/@me failed", e))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let body: String = resp.error_text().await.chars().take(300).collect();
        return Err(format!("users/@me {code}: {body}"));
    }
    let v: Value = resp.json_capped("users/@me decode").await?;
    let id = v
        .get("id")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let name = v
        .get("username")
        .and_then(|s| s.as_str())
        .unwrap_or("bot")
        .to_string();
    Ok((id, name))
}

pub async fn validate(token: &str) -> Result<String, String> {
    fetch_me(token).await.map(|(_, name)| name)
}

/// A MESSAGE_CREATE that may reach the agent.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Incoming {
    pub channel_id: String,
    pub sender: String,
    pub name: String,
    pub text: String,
    pub is_direct: bool,
    pub mentions_bot: bool,
}

/// Read a MESSAGE_CREATE payload, skipping bot, webhook and system messages.
pub(crate) fn read_message(d: &Value, bot_id: &str) -> Option<Incoming> {
    if d.pointer("/author/bot").and_then(Value::as_bool) == Some(true)
        || d.pointer("/author/system").and_then(Value::as_bool) == Some(true)
        || d.get("webhook_id").is_some_and(|w| !w.is_null())
    {
        return None;
    }
    // 0 = default, 19 = reply; everything else is a system message.
    let kind = d.get("type").and_then(Value::as_u64).unwrap_or(0);
    if kind != 0 && kind != 19 {
        return None;
    }
    let sender = d
        .pointer("/author/id")
        .and_then(|s| s.as_str())?
        .to_string();
    let channel_id = d.get("channel_id").and_then(|s| s.as_str())?.to_string();
    let content = d.get("content").and_then(|s| s.as_str()).unwrap_or("");
    if content.is_empty() || channel_id.is_empty() || sender.is_empty() {
        return None;
    }
    let is_direct = d.get("guild_id").is_none_or(Value::is_null);
    let mentions_bot = !bot_id.is_empty()
        && d.get("mentions")
            .and_then(Value::as_array)
            .is_some_and(|a| {
                a.iter()
                    .any(|m| m.get("id").and_then(Value::as_str) == Some(bot_id))
            });
    let text = if bot_id.is_empty() {
        content.to_string()
    } else {
        content
            .replace(&format!("<@{bot_id}>"), "")
            .replace(&format!("<@!{bot_id}>"), "")
            .trim()
            .to_string()
    };
    let name = d
        .pointer("/author/username")
        .and_then(|s| s.as_str())
        .unwrap_or("user")
        .to_string();
    Some(Incoming {
        channel_id,
        sender,
        name,
        text,
        is_direct,
        mentions_bot,
    })
}

/// Why the gateway will refuse this bot again however often it reconnects,
/// for a close code that means that.
fn permanent_close(code: u16) -> Option<&'static str> {
    Some(match code {
        4004 => "the bot token was rejected",
        4010 | 4011 => "the bot needs sharding, which is not supported",
        4012 => "this gateway version is no longer accepted",
        4013 => "the requested intents are not valid",
        4014 => "enable the Message Content intent for the bot in the Discord developer portal",
        _ => return None,
    })
}

pub async fn run(ctx: GwCtx) {
    // Empty until the "who am I" call succeeds; mentions need it.
    let mut bot_id = String::new();
    // Reconnect loop: re-run the entire connect/identify on any socket close.
    let mut backoff = super::Backoff::new();
    loop {
        let started = std::time::Instant::now();
        if bot_id.is_empty() {
            if let Ok((id, name)) = fetch_me(&ctx.token).await {
                set_username("discord", Some(name));
                bot_id = id;
            }
        }
        let mut refused = false;
        if let Err(e) = run_once(&ctx, &bot_id, &mut refused).await {
            set_error("discord", Some(e));
        }
        if refused {
            // Idle with the reason shown until the channel is restarted:
            // identifying over and over would get the token reset.
            std::future::pending::<()>().await;
        }
        // A connection that lasted a while was healthy — reset so a later
        // transient drop reconnects fast; otherwise grow the delay so a revoked
        // token / persistent failure can't hammer the gateway (review M2).
        if started.elapsed() >= std::time::Duration::from_secs(60) {
            backoff.reset();
        }
        backoff.sleep().await;
    }
}

/// One gateway connection. `refused` is set when reconnecting cannot help.
async fn run_once(ctx: &GwCtx, bot_id: &str, refused: &mut bool) -> Result<(), String> {
    // Discover the gateway URL.
    let gw: Value = client(15)?
        .get(format!("{API}/gateway"))
        .send()
        .await
        .map_err(|e| net_err("gateway lookup failed", e))?
        .json_capped("gateway lookup decode")
        .await?;
    let base = gw
        .get("url")
        .and_then(|s| s.as_str())
        .ok_or_else(|| "gateway url missing".to_string())?;
    let url = format!("{base}/?v=10&encoding=json");

    let ws_stream = super::transport::ws_connect(&url, super::transport::Reach::Public).await?;
    let (write, mut read) = ws_stream.split();
    let writer = Arc::new(AsyncMutex::new(write));

    // Shared last-seen sequence number; the heartbeat task sends it in op 1.
    let last_seq: Arc<AsyncMutex<Option<i64>>> = Arc::new(AsyncMutex::new(None));
    let mut hb_task: Option<tokio::task::JoinHandle<()>> = None;
    // Liveness flag for the heartbeat task: it flips this to false when it exits
    // (send failure, break, or panic) so the read loop can reconnect immediately
    // instead of waiting ~45s for the server's close frame.
    let hb_alive: Arc<AtomicBool> = Arc::new(AtomicBool::new(true));
    let mut identified = false;

    set_error("discord", None);

    loop {
        // Bound the read so a silent-but-open (zombie) socket that stops sending
        // events AND heartbeat ACKs is detected instead of parking forever; the
        // gateway heartbeats well under this window in normal operation.
        let frame =
            match tokio::time::timeout(std::time::Duration::from_secs(90), read.next()).await {
                Ok(Some(f)) => f,
                Ok(None) => break, // stream ended
                Err(_) => {
                    if let Some(h) = hb_task.take() {
                        h.abort();
                    }
                    return Err("read timeout (no gateway traffic)".to_string());
                }
            };
        // If the heartbeat task has died, the connection is effectively dead —
        // reconnect now rather than waiting for the server's close frame.
        if !hb_alive.load(Ordering::Relaxed) {
            if let Some(h) = hb_task.take() {
                h.abort();
            }
            return Err("heartbeat task stopped".to_string());
        }
        let msg = match frame {
            Ok(m) => m,
            Err(e) => {
                if let Some(h) = hb_task.take() {
                    h.abort();
                }
                return Err(format!("ws read error: {e}"));
            }
        };
        let txt = match msg {
            Message::Text(t) => t,
            Message::Binary(b) => String::from_utf8_lossy(&b).to_string(),
            Message::Ping(p) => {
                let mut w = writer.lock().await;
                let _ = w.send(Message::Pong(p)).await;
                continue;
            }
            Message::Close(frame) => {
                if let Some(h) = hb_task.take() {
                    h.abort();
                }
                let code = frame.map(|f| u16::from(f.code));
                if let Some(why) = code.and_then(permanent_close) {
                    *refused = true;
                    return Err(format!(
                        "Discord closed the connection: {why}. Turn the channel off and on \
                         once that is fixed."
                    ));
                }
                return Err(match code {
                    Some(c) => format!("ws closed by server (code {c})"),
                    None => "ws closed by server".to_string(),
                });
            }
            _ => continue,
        };

        let payload: Value = match serde_json::from_str(&txt) {
            Ok(v) => v,
            Err(_) => continue,
        };

        // Track sequence number from every payload (op 0 carries `s`).
        if let Some(s) = payload.get("s").and_then(|n| n.as_i64()) {
            *last_seq.lock().await = Some(s);
        }

        let op = payload.get("op").and_then(|n| n.as_i64()).unwrap_or(-1);
        match op {
            10 => {
                // Hello: start heartbeat, then identify.
                let interval = payload
                    .pointer("/d/heartbeat_interval")
                    .and_then(|n| n.as_u64())
                    .unwrap_or(41250);
                // Drop any prior heartbeat task before starting a new one.
                if let Some(h) = hb_task.take() {
                    h.abort();
                }
                let hb_writer = writer.clone();
                let hb_seq = last_seq.clone();
                let hb_flag = hb_alive.clone();
                hb_alive.store(true, Ordering::Relaxed);
                hb_task = Some(tokio::spawn(async move {
                    // Guard flips the liveness flag false on ANY exit (break or panic)
                    // so the read loop notices the dead connection promptly.
                    struct AliveGuard(Arc<AtomicBool>);
                    impl Drop for AliveGuard {
                        fn drop(&mut self) {
                            self.0.store(false, Ordering::Relaxed);
                        }
                    }
                    let _guard = AliveGuard(hb_flag);
                    loop {
                        tokio::time::sleep(std::time::Duration::from_millis(interval)).await;
                        let seq = *hb_seq.lock().await;
                        let beat = json!({ "op": 1, "d": seq });
                        let mut w = hb_writer.lock().await;
                        if w.send(Message::Text(beat.to_string())).await.is_err() {
                            break;
                        }
                    }
                }));

                if !identified {
                    let identify = json!({
                        "op": 2,
                        "d": {
                            "token": ctx.token,
                            "intents": intents(groups_allowed(&ctx.fields)),
                            "properties": {
                                "os": "mac",
                                "browser": "froglips",
                                "device": "froglips"
                            }
                        }
                    });
                    let mut w = writer.lock().await;
                    if let Err(e) = w.send(Message::Text(identify.to_string())).await {
                        drop(w);
                        if let Some(h) = hb_task.take() {
                            h.abort();
                        }
                        return Err(format!("identify send failed: {e}"));
                    }
                    identified = true;
                }
            }
            1 => {
                // Server requested an immediate heartbeat.
                let seq = *last_seq.lock().await;
                let beat = json!({ "op": 1, "d": seq });
                let mut w = writer.lock().await;
                let _ = w.send(Message::Text(beat.to_string())).await;
            }
            7 | 9 => {
                // Reconnect / Invalid Session: drop the connection and reconnect.
                if let Some(h) = hb_task.take() {
                    h.abort();
                }
                return Err("gateway requested reconnect".to_string());
            }
            0 => {
                let t = payload.get("t").and_then(|s| s.as_str()).unwrap_or("");
                if t == "MESSAGE_CREATE" {
                    let Some(m) = payload.get("d").and_then(|d| read_message(d, bot_id)) else {
                        continue;
                    };
                    if !room_allowed(ctx, m.is_direct, m.mentions_bot) {
                        continue;
                    }
                    if !accept(ctx, &m.sender) {
                        continue;
                    }
                    emit(ctx, &m.channel_id, &m.sender, &m.name, &m.text, m.is_direct);
                }
            }
            _ => {}
        }
    }

    if let Some(h) = hb_task.take() {
        h.abort();
    }
    Err("ws stream ended".to_string())
}

/// Message body with embeds suppressed and no mention pings.
pub(crate) fn send_payload(part: &str) -> Value {
    json!({
        "content": part,
        "flags": SUPPRESS_EMBEDS,
        "allowed_mentions": { "parse": [] },
    })
}

pub async fn send(token: &str, _fields: &Value, target: &str, text: &str) -> Result<(), String> {
    let token = token.trim();
    if target.is_empty() || !target.chars().all(|c| c.is_ascii_digit()) {
        return Err("bad channel id".into());
    }
    let client = client(30)?;
    let url = format!("{API}/channels/{target}/messages");
    send_parts(&client, &url, token, text).await
}

/// Times one part is sent again after a rate-limit answer.
const RATE_RETRIES: u32 = 5;
/// Longest wait honoured for one rate-limit answer.
const MAX_RETRY_AFTER_SECS: f64 = 60.0;

/// Send `text` in parts, waiting out the rate limit between them.
async fn send_parts(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    text: &str,
) -> Result<(), String> {
    for part in chunk(text, MAX_CHARS) {
        let mut retries = 0;
        loop {
            let resp = client
                .post(url)
                .header("Authorization", format!("Bot {token}"))
                .json(&send_payload(&part))
                .send()
                .await
                .map_err(|e| net_err("send failed", e))?;
            let code = resp.status();
            if code.is_success() {
                break;
            }
            let body = resp.error_text().await;
            let wait = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("retry_after").and_then(Value::as_f64))
                .filter(|s| (0.0..=MAX_RETRY_AFTER_SECS).contains(s));
            match wait {
                Some(secs) if code.as_u16() == 429 && retries < RATE_RETRIES => {
                    retries += 1;
                    tokio::time::sleep(std::time::Duration::from_secs_f64(secs)).await;
                }
                _ => {
                    let body: String = body.chars().take(300).collect();
                    return Err(format!("send {code}: {body}"));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_refusals_stop_the_reconnecting() {
        for code in [4004, 4010, 4011, 4012, 4013, 4014] {
            assert!(permanent_close(code).is_some(), "{code}");
        }
        for code in [1000, 4000, 4007, 4008, 4009] {
            assert!(permanent_close(code).is_none(), "{code}");
        }
    }

    #[tokio::test]
    async fn a_rate_limited_part_is_sent_again() {
        use crate::net::test_support::{response, FakeServer};
        use std::sync::atomic::AtomicUsize;
        let n = AtomicUsize::new(0);
        let server = FakeServer::start(move |_| {
            if n.fetch_add(1, Ordering::SeqCst) == 1 {
                response("429 Too Many Requests", br#"{"retry_after":0.05}"#)
            } else {
                response("200 OK", b"{}")
            }
        })
        .await;
        let c = client(10).unwrap();
        let url = format!("http://127.0.0.1:{}/m", server.port);
        send_parts(&c, &url, "t", &"a".repeat(MAX_CHARS * 2))
            .await
            .unwrap();
        assert_eq!(server.requests().len(), 3);
    }

    #[test]
    fn payload_suppresses_embeds_and_mentions() {
        let p = send_payload("hi");
        assert_eq!(p["flags"], json!(4));
        assert_eq!(p.pointer("/allowed_mentions/parse"), Some(&json!([])));
    }

    #[test]
    fn guild_channels_are_subscribed_only_with_groups_on() {
        assert_eq!(intents(false) & GUILD_MESSAGES, 0);
        assert_ne!(intents(true) & GUILD_MESSAGES, 0);
        assert_ne!(intents(false) & DIRECT_MESSAGES, 0);
    }

    #[test]
    fn dm_vs_guild_and_mentions() {
        let dm =
            json!({ "author": { "id": "1", "username": "a" }, "channel_id": "9", "content": "hi" });
        assert!(read_message(&dm, "42").unwrap().is_direct);
        let guild =
            json!({ "author": { "id": "1" }, "channel_id": "9", "guild_id": "7", "content": "hi" });
        let g = read_message(&guild, "42").unwrap();
        assert!(!g.is_direct && !g.mentions_bot);
        let men = json!({ "author": { "id": "1" }, "channel_id": "9", "guild_id": "7",
            "content": "<@42> hi", "mentions": [{ "id": "42" }] });
        let m = read_message(&men, "42").unwrap();
        assert!(m.mentions_bot);
        assert_eq!(m.text, "hi");
    }

    #[test]
    fn bot_webhook_and_system_messages_are_ignored() {
        let bot =
            json!({ "author": { "id": "1", "bot": true }, "channel_id": "9", "content": "x" });
        assert!(read_message(&bot, "42").is_none());
        let hook = json!({ "author": { "id": "1" }, "webhook_id": "5", "channel_id": "9", "content": "x" });
        assert!(read_message(&hook, "42").is_none());
        let sys = json!({ "author": { "id": "1" }, "type": 7, "channel_id": "9", "content": "x" });
        assert!(read_message(&sys, "42").is_none());
        let reply =
            json!({ "author": { "id": "1" }, "type": 19, "channel_id": "9", "content": "x" });
        assert!(read_message(&reply, "42").is_some());
    }
}
