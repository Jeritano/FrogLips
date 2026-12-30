//! Mattermost connector — WebSocket event stream + REST posts (self-hosted).
//!
//! Connects to `{server}/api/v4/websocket` (wss/ws), authenticates with the bot
//! access token, and listens for `posted` events. The bot's own posts and any
//! webhook, bot, plugin or system post are skipped. Replies go back via REST
//! `POST /api/v4/posts`.

use super::transport::CappedBody;
use super::{
    accept, chunk, emit, mentions_handle, net_err, room_allowed, set_error, set_username, GwCtx,
};
use futures::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

const MAX_CHARS: usize = 14000;
/// Longer than the server's 60s ping interval, so a quiet socket stays open.
const READ_TIMEOUT: Duration = Duration::from_secs(90);

/// Normalize the configured server URL to a scheme://host[:port] base with no
/// trailing slash and no path.
fn server_base(fields: &Value) -> Result<String, String> {
    let raw = fields
        .get("server_url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "no server_url configured".to_string())?;
    // Reject plaintext http:// to a non-localhost server (review M7).
    super::normalize_base_url(raw)
}

/// Derive the WebSocket URL (`/api/v4/websocket`) from the HTTP server base.
fn websocket_url(base: &str) -> String {
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        // No scheme given — assume TLS.
        format!("wss://{base}")
    };
    format!("{ws_base}/api/v4/websocket")
}

/// GET /api/v4/users/me with the bot token; returns the parsed user object.
async fn fetch_me(base: &str, token: &str) -> Result<Value, String> {
    if token.trim().is_empty() {
        return Err("no token stored".into());
    }
    let client = super::transport::server_client(base, 15).await?;
    let resp = client
        .get(format!("{base}/api/v4/users/me"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| net_err("users/me failed", e))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let body: String = resp.error_text().await.chars().take(300).collect();
        return Err(format!("users/me {code}: {body}"));
    }
    resp.json_capped("users/me decode").await
}

pub async fn validate(token: &str, fields: &Value) -> Result<String, String> {
    let base = server_base(fields)?;
    let me = fetch_me(&base, token).await?;
    Ok(me
        .get("username")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("bot")
        .to_string())
}

fn prop_set(post: &Value, key: &str) -> bool {
    match post.pointer(&format!("/props/{key}")) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty() && s != "false",
        Some(Value::Null) | None => false,
        Some(_) => true,
    }
}

/// A post that may reach the agent.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Incoming {
    pub channel_id: String,
    pub user_id: String,
    pub text: String,
    pub is_direct: bool,
    pub mentions_bot: bool,
}

/// Read a `posted` event. Skips webhook/bot/plugin/app posts, system posts
/// (non-empty `type`) and the bot's own posts.
pub(crate) fn read_posted(
    event: &Value,
    bot_user_id: &str,
    bot_username: &str,
) -> Option<Incoming> {
    if event.get("event").and_then(|s| s.as_str()) != Some("posted") {
        return None;
    }
    // `data.post` is a JSON-encoded STRING — parse it.
    let post_str = event.pointer("/data/post").and_then(|s| s.as_str())?;
    let post: Value = serde_json::from_str(post_str).ok()?;
    if ["from_webhook", "from_bot", "from_plugin", "from_oauth_app"]
        .iter()
        .any(|k| prop_set(&post, k))
    {
        return None;
    }
    if post
        .get("type")
        .and_then(|s| s.as_str())
        .is_some_and(|t| !t.is_empty())
    {
        return None;
    }
    let user_id = post.get("user_id").and_then(|s| s.as_str()).unwrap_or("");
    let channel_id = post
        .get("channel_id")
        .and_then(|s| s.as_str())
        .unwrap_or("");
    let message = post.get("message").and_then(|s| s.as_str()).unwrap_or("");
    if user_id.is_empty() || channel_id.is_empty() || message.is_empty() {
        return None;
    }
    // Fail closed (review H2): without our own id an echo loop can't be ruled
    // out, so don't act. Also skip own posts.
    if bot_user_id.is_empty() || user_id == bot_user_id {
        return None;
    }
    let is_direct = event.pointer("/data/channel_type").and_then(|s| s.as_str()) == Some("D");
    // `data.mentions` is a JSON-encoded array of mentioned user ids.
    let listed = event
        .pointer("/data/mentions")
        .and_then(|s| s.as_str())
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .is_some_and(|ids| ids.iter().any(|i| i == bot_user_id));
    let mentions_bot =
        listed || (!bot_username.is_empty() && mentions_handle(message, bot_username));
    Some(Incoming {
        channel_id: channel_id.to_string(),
        user_id: user_id.to_string(),
        text: message.to_string(),
        is_direct,
        mentions_bot,
    })
}

pub async fn run(ctx: GwCtx) {
    let base = match server_base(&ctx.fields) {
        Ok(b) => b,
        Err(e) => {
            set_error("mattermost", Some(e));
            // No valid config — idle until the task is aborted.
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            }
        }
    };

    // One-time identity lookup so we can ignore the bot's own posts.
    let mut bot_user_id = String::new();
    let mut bot_username = String::new();
    let learn = |me: &Value, id: &mut String, name: &mut String| {
        if let Some(n) = me.get("username").and_then(|s| s.as_str()) {
            set_username("mattermost", Some(n.to_string()));
            *name = n.to_string();
        }
        if let Some(i) = me.get("id").and_then(|s| s.as_str()) {
            *id = i.to_string();
        }
    };
    match fetch_me(&base, &ctx.token).await {
        Ok(me) => learn(&me, &mut bot_user_id, &mut bot_username),
        Err(e) => {
            // Surface the error but still try to connect — re-fetch in loop.
            set_error("mattermost", Some(e));
        }
    }

    let ws_url = websocket_url(&base);
    // Per-process monotonic sequence id for outgoing WS actions (not reset per
    // connection). A u64 at this rate is not expected to wrap.
    let mut seq: u64 = 1;
    let mut backoff = super::Backoff::new();

    loop {
        // Refresh identity if we still don't have a bot id.
        if bot_user_id.is_empty() {
            if let Ok(me) = fetch_me(&base, &ctx.token).await {
                learn(&me, &mut bot_user_id, &mut bot_username);
            }
        }

        let mut stream =
            match super::transport::ws_connect(&ws_url, super::transport::Reach::Lan).await {
                Ok(s) => s,
                Err(e) => {
                    set_error("mattermost", Some(format!("connect failed: {e}")));
                    backoff.sleep().await;
                    continue;
                }
            };

        // Authentication challenge.
        let auth = serde_json::json!({
            "seq": seq,
            "action": "authentication_challenge",
            "data": { "token": ctx.token },
        });
        seq += 1;
        if let Err(e) = stream.send(Message::Text(auth.to_string())).await {
            set_error("mattermost", Some(format!("auth send failed: {e}")));
            backoff.sleep().await;
            continue;
        }

        set_error("mattermost", None);
        let connected = std::time::Instant::now();

        // Read events until the socket drops, then reconnect.
        // Bound each read so a stale-but-open socket can't hang the task
        // forever; on timeout, break and let the loop re-establish the socket.
        loop {
            let frame = match tokio::time::timeout(READ_TIMEOUT, stream.next()).await {
                Ok(Some(frame)) => frame,
                // Stream ended.
                Ok(None) => break,
                // No traffic — assume the socket is stale; reconnect.
                Err(_) => {
                    set_error("mattermost", Some("read timeout".into()));
                    break;
                }
            };
            let msg = match frame {
                Ok(m) => m,
                Err(e) => {
                    set_error("mattermost", Some(format!("read error: {e}")));
                    break;
                }
            };
            let payload = match msg {
                Message::Text(t) => t.to_string(),
                Message::Binary(b) => match String::from_utf8(b) {
                    Ok(s) => s,
                    Err(_) => continue,
                },
                Message::Ping(p) => {
                    let _ = stream.send(Message::Pong(p)).await;
                    continue;
                }
                Message::Close(_) => {
                    set_error("mattermost", Some("server closed connection".into()));
                    break;
                }
                _ => continue,
            };

            let event: Value = match serde_json::from_str(&payload) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let Some(m) = read_posted(&event, &bot_user_id, &bot_username) else {
                continue;
            };
            if !room_allowed(&ctx, m.is_direct, m.mentions_bot) {
                continue;
            }
            if !accept(&ctx, &m.user_id) {
                continue;
            }
            emit(
                &ctx,
                &m.channel_id,
                &m.user_id,
                &m.user_id,
                &m.text,
                m.is_direct,
            );
        }

        // Socket closed — back off (exponential, review M2) and reconnect. Only
        // a connection that lasted resets the delay, so a rejected token is
        // not retried every few seconds.
        if connected.elapsed() >= READ_TIMEOUT {
            backoff.reset();
        }
        backoff.sleep().await;
    }
}

/// Create-post body. Room-wide mentions (`@channel`, `@all`, `@here`) are
/// broken, so the post notifies nobody beyond the conversation.
pub(crate) fn send_payload(target: &str, part: &str) -> Value {
    serde_json::json!({
        "channel_id": target,
        "message": super::defang::break_room_mentions(part),
    })
}

pub async fn send(token: &str, fields: &Value, target: &str, text: &str) -> Result<(), String> {
    let base = server_base(fields)?;
    let client = super::transport::server_client(&base, 30).await?;
    let url = format!("{base}/api/v4/posts");
    for part in chunk(text, MAX_CHARS) {
        let resp = client
            .post(&url)
            .bearer_auth(token)
            .json(&send_payload(target, &part))
            .send()
            .await
            .map_err(|e| net_err("create post failed", e))?;
        if !resp.status().is_success() {
            let code = resp.status();
            let body: String = resp.error_text().await.chars().take(300).collect();
            return Err(format!("create post {code}: {body}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn posted(post: Value, channel_type: &str, mentions: Option<&str>) -> Value {
        let mut data = json!({ "post": post.to_string(), "channel_type": channel_type });
        if let Some(m) = mentions {
            data["mentions"] = json!(m);
        }
        json!({ "event": "posted", "data": data })
    }

    #[test]
    fn payload_cannot_mention_the_room() {
        let p = send_payload("c1", "@channel @ALL @here: read this, mail me@here.example");
        let m = p["message"].as_str().unwrap();
        for w in ["@channel", "@all", "@here:"] {
            assert!(!m.to_lowercase().contains(w), "{m}");
        }
        assert!(m.ends_with("me@here.example"), "{m}");
        assert_eq!(p["channel_id"], json!("c1"));
    }

    #[test]
    fn webhook_bot_and_system_posts_are_ignored() {
        let hook = json!({ "user_id": "u1", "channel_id": "c1", "message": "x", "props": { "from_webhook": "true" } });
        assert!(read_posted(&posted(hook, "D", None), "bot", "frog").is_none());
        let bot = json!({ "user_id": "u1", "channel_id": "c1", "message": "x", "props": { "from_bot": "true" } });
        assert!(read_posted(&posted(bot, "D", None), "bot", "frog").is_none());
        let sys = json!({ "user_id": "u1", "channel_id": "c1", "message": "x", "type": "system_join_channel" });
        assert!(read_posted(&posted(sys, "D", None), "bot", "frog").is_none());
        let own = json!({ "user_id": "bot", "channel_id": "c1", "message": "x" });
        assert!(read_posted(&posted(own, "D", None), "bot", "frog").is_none());
    }

    #[test]
    fn plain_user_posts_are_read() {
        let p = json!({ "user_id": "u1", "channel_id": "c1", "message": "hello", "props": {} });
        let m = read_posted(&posted(p, "D", None), "bot", "frog").unwrap();
        assert!(m.is_direct);
        assert_eq!(m.text, "hello");
    }

    #[tokio::test]
    async fn a_server_cannot_redirect_posts_or_lookups_elsewhere() {
        use crate::net::test_support::{response, FakeServer};
        let inside = FakeServer::start(|_| response("200 OK", b"{}")).await;
        let to = format!("http://127.0.0.1:{}/hook", inside.port);
        // A 307 would send the same body on to the new address.
        let server = FakeServer::start(move |_| {
            response(&format!("307 Temporary Redirect\r\nLocation: {to}"), b"")
        })
        .await;
        let fields = json!({ "server_url": format!("http://127.0.0.1:{}", server.port) });
        let _here = crate::listener::test_support::stand_in(server.port);
        let refused = crate::messaging::transport::REDIRECT_REFUSED;
        let e = send("t", &fields, "c1", "hello").await.unwrap_err();
        assert!(e.contains(refused), "{e}");
        let e = validate("t", &fields).await.unwrap_err();
        assert!(e.contains(refused), "{e}");
        assert_eq!(server.requests().len(), 2);
        assert!(inside.requests().is_empty());
    }

    #[test]
    fn channel_posts_need_a_mention() {
        let p = json!({ "user_id": "u1", "channel_id": "c1", "message": "hello" });
        let m = read_posted(&posted(p.clone(), "O", None), "bot", "frog").unwrap();
        assert!(!m.is_direct && !m.mentions_bot);
        let m2 = read_posted(&posted(p, "O", Some("[\"bot\"]")), "bot", "frog").unwrap();
        assert!(m2.mentions_bot);
        let p3 = json!({ "user_id": "u1", "channel_id": "c1", "message": "@frog hi" });
        assert!(
            read_posted(&posted(p3, "P", None), "bot", "frog")
                .unwrap()
                .mentions_bot
        );
    }
}
