//! Slack connector — Socket Mode (WebSocket), no public endpoint.
//!
//! `token` holds BOTH secrets as "app_token|bot_token" (split on the first `|`):
//!   • app_token  (xapp-...) opens the Socket Mode connection.
//!   • bot_token  (xoxb-...) calls the Web API (auth.test / chat.postMessage).

use super::transport::CappedBody;
use super::{accept, chunk, emit, net_err, room_allowed, set_error, GwCtx};
use futures::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

const MAX_CHARS: usize = 3500;

/// Split the stored secret into (app_token, bot_token) on the first `|`.
fn split_tokens(token: &str) -> Result<(String, String), String> {
    match token.split_once('|') {
        Some((app, bot)) => {
            let app = app.trim().to_string();
            let bot = bot.trim().to_string();
            if app.is_empty() || bot.is_empty() {
                Err("expected 'app_token|bot_token' (one is empty)".into())
            } else {
                Ok((app, bot))
            }
        }
        None => Err("expected 'app_token|bot_token' separated by '|'".into()),
    }
}

fn http_client(timeout: u64) -> Result<reqwest::Client, String> {
    super::transport::http_client(timeout)
}

/// auth.test: returns (bot user id, bot user name).
async fn auth_test(token: &str) -> Result<(String, String), String> {
    if token.trim().is_empty() {
        return Err("no token stored".into());
    }
    let (_app, bot) = split_tokens(token)?;
    let client = http_client(15)?;
    let v: Value = client
        .post("https://slack.com/api/auth.test")
        .bearer_auth(&bot)
        .send()
        .await
        .map_err(|e| net_err("auth.test failed", e))?
        .json_capped("auth.test decode")
        .await?;
    if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
        Ok((
            v.get("user_id")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string(),
            v.get("user")
                .and_then(|s| s.as_str())
                .unwrap_or("bot")
                .to_string(),
        ))
    } else {
        Err(v
            .get("error")
            .and_then(|s| s.as_str())
            .unwrap_or("invalid token")
            .to_string())
    }
}

/// Validate the bot token via auth.test; returns the bot user name on success.
pub async fn validate(token: &str, _fields: &Value) -> Result<String, String> {
    auth_test(token).await.map(|(_, name)| name)
}

/// Open a Socket Mode WebSocket URL using the app-level token.
async fn open_connection(client: &reqwest::Client, app_token: &str) -> Result<String, String> {
    let v: Value = client
        .post("https://slack.com/api/apps.connections.open")
        .bearer_auth(app_token)
        .send()
        .await
        .map_err(|e| net_err("apps.connections.open failed", e))?
        .json_capped("apps.connections.open decode")
        .await?;
    if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
        v.get("url")
            .and_then(|s| s.as_str())
            .map(String::from)
            .ok_or_else(|| "apps.connections.open returned no url".into())
    } else {
        Err(v
            .get("error")
            .and_then(|s| s.as_str())
            .unwrap_or("apps.connections.open rejected")
            .to_string())
    }
}

pub async fn run(ctx: GwCtx) {
    // Empty until auth.test succeeds; mentions need it.
    let mut bot_user_id = String::new();
    let (app_token, _bot_token) = match split_tokens(&ctx.token) {
        Ok(t) => t,
        Err(e) => {
            set_error("slack", Some(e));
            // Token shape is wrong; keep the task alive but idle so it can be
            // reconfigured + restarted without bricking the registry.
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            }
        }
    };

    let client = match http_client(20) {
        Ok(c) => c,
        Err(e) => {
            set_error("slack", Some(e));
            return;
        }
    };

    let mut backoff = super::Backoff::new();
    loop {
        if bot_user_id.is_empty() {
            if let Ok((id, name)) = auth_test(&ctx.token).await {
                super::set_username("slack", Some(name));
                bot_user_id = id;
            }
        }

        // 1) Negotiate a Socket Mode WSS URL. `apps.connections.open` is rate
        // limited, so a persistent failure must back off (review M2) rather than
        // hammer the endpoint every 5s and risk a throttle/ban.
        let url = match open_connection(&client, &app_token).await {
            Ok(u) => u,
            Err(e) => {
                set_error("slack", Some(e));
                backoff.sleep().await;
                continue;
            }
        };

        // 2) Connect the WebSocket.
        let ws = match super::transport::ws_connect(&url, super::transport::Reach::Public).await {
            Ok(ws) => ws,
            Err(e) => {
                set_error("slack", Some(e));
                backoff.sleep().await;
                continue;
            }
        };
        set_error("slack", None);
        let connected = std::time::Instant::now();
        let (mut write, mut read) = ws.split();

        // 3) Pump frames until the socket drops, then reconnect.
        // Bound each read so a stale-but-open socket can't hang the task
        // forever; on timeout, break and let the loop re-establish the socket.
        loop {
            let frame = match tokio::time::timeout(Duration::from_secs(60), read.next()).await {
                Ok(Some(frame)) => frame,
                // Stream ended.
                Ok(None) => break,
                // No traffic for 60s — assume the socket is stale; reconnect.
                Err(_) => {
                    set_error("slack", Some("read timeout".into()));
                    break;
                }
            };
            let msg = match frame {
                Ok(m) => m,
                Err(e) => {
                    set_error("slack", Some(format!("ws read error: {e}")));
                    break;
                }
            };
            match msg {
                Message::Text(txt) => {
                    let v: Value = match serde_json::from_str(&txt) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    let typ = v.get("type").and_then(|s| s.as_str()).unwrap_or("");

                    if typ == "hello" {
                        continue;
                    }
                    if typ == "disconnect" {
                        // Slack asks us to reconnect (refresh/too many connections).
                        break;
                    }

                    // ACK any enveloped message immediately so Slack doesn't retry.
                    if let Some(env_id) = v.get("envelope_id").and_then(|s| s.as_str()) {
                        let ack = serde_json::json!({ "envelope_id": env_id }).to_string();
                        if let Err(e) = write.send(Message::Text(ack)).await {
                            set_error("slack", Some(format!("ack failed: {e}")));
                            break;
                        }
                    }

                    if typ == "events_api" {
                        if let Some(event) = v.pointer("/payload/event") {
                            handle_event(&ctx, event, &bot_user_id);
                        }
                    } else if v.get("envelope_id").is_some() {
                        // Enveloped but not an Events API event (slash command /
                        // interactivity). We ACK above so Slack won't redeliver,
                        // but don't silently drop it without a trace (review M8).
                        tracing::debug!(
                            target: "messaging",
                            "slack: unsupported enveloped frame type '{typ}' (ACKed, not handled)"
                        );
                    }
                }
                Message::Ping(p) => {
                    let _ = write.send(Message::Pong(p)).await;
                }
                Message::Close(_) => {
                    break;
                }
                _ => {}
            }
        }

        // Socket dropped or asked us to reconnect; loop and re-open.
        set_error("slack", Some("reconnecting".into()));
        // Only a connection that lasted resets the delay.
        if connected.elapsed() >= Duration::from_secs(60) {
            backoff.reset();
        }
        backoff.sleep().await;
    }
}

/// A user message that may reach the agent.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Incoming {
    pub channel: String,
    pub user: String,
    pub text: String,
    pub is_direct: bool,
    pub mentions_bot: bool,
}

/// Slack sends `&`, `<` and `>` in message text as entities.
fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Read an Events API event: only plain user posts (no bot, integration or
/// subtype messages).
pub(crate) fn read_event(event: &Value, bot_user_id: &str) -> Option<Incoming> {
    if event.get("type").and_then(|s| s.as_str()) != Some("message") {
        return None;
    }
    if event.get("bot_id").is_some()
        || event.get("bot_profile").is_some()
        || event.get("subtype").and_then(|s| s.as_str()).is_some()
    {
        return None;
    }
    let user = event.get("user").and_then(|s| s.as_str())?.to_string();
    let channel = event.get("channel").and_then(|s| s.as_str())?.to_string();
    let raw = event.get("text").and_then(|s| s.as_str()).unwrap_or("");
    let is_direct = event.get("channel_type").and_then(|s| s.as_str()) == Some("im");
    let tag = format!("<@{bot_user_id}>");
    let mentions_bot = !bot_user_id.is_empty() && raw.contains(&tag);
    let text = if mentions_bot {
        unescape(raw.replace(&tag, "").trim())
    } else {
        unescape(raw)
    };
    Some(Incoming {
        channel,
        user,
        text,
        is_direct,
        mentions_bot,
    })
}

/// Process a single Events API event object, emitting allowed user messages.
fn handle_event(ctx: &GwCtx, event: &Value, bot_user_id: &str) {
    let Some(m) = read_event(event, bot_user_id) else {
        return;
    };
    if !room_allowed(ctx, m.is_direct, m.mentions_bot) {
        return;
    }
    if !accept(ctx, &m.user) {
        return;
    }
    emit(ctx, &m.channel, &m.user, &m.user, &m.text, m.is_direct);
}

/// chat.postMessage body with link and media unfurling off. The text is
/// escaped and room-wide mentions are broken, so it can notify nobody.
pub(crate) fn send_payload(target: &str, part: &str) -> Value {
    serde_json::json!({
        "channel": target,
        "text": super::defang::slack_escape(&super::defang::break_room_mentions(part)),
        "unfurl_links": false,
        "unfurl_media": false,
        "link_names": false,
        "parse": "none",
    })
}

pub async fn send(token: &str, _fields: &Value, target: &str, text: &str) -> Result<(), String> {
    let (_app, bot) = split_tokens(token)?;
    let client = http_client(30)?;
    for part in chunk(text, MAX_CHARS) {
        let v: Value = client
            .post("https://slack.com/api/chat.postMessage")
            .bearer_auth(&bot)
            .json(&send_payload(target, &part))
            .send()
            .await
            .map_err(|e| net_err("chat.postMessage failed", e))?
            .json_capped("chat.postMessage decode")
            .await?;
        if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
            return Err(v
                .get("error")
                .and_then(|s| s.as_str())
                .unwrap_or("chat.postMessage rejected")
                .to_string());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn typed_characters_arrive_as_typed() {
        let ev = serde_json::json!({ "type": "message", "user": "U1", "channel": "D1",
            "channel_type": "im", "text": "<@UBOT> if a &lt; b &amp;&amp; c &gt; d: &amp;lt;" });
        assert_eq!(
            read_event(&ev, "UBOT").unwrap().text,
            "if a < b && c > d: &lt;"
        );
    }

    #[test]
    fn payload_turns_unfurling_off() {
        let p = send_payload("C1", "hi");
        assert_eq!(p["unfurl_links"], json!(false));
        assert_eq!(p["unfurl_media"], json!(false));
        assert_eq!(p["text"], json!("hi"));
    }

    #[test]
    fn payload_cannot_mention_the_room() {
        let p = send_payload(
            "C1",
            "<!channel> <!here> <!everyone> <!subteam^S1> <@U1> @here go",
        );
        let text = p["text"].as_str().unwrap();
        assert!(!text.contains('<') && !text.contains('>'), "{text}");
        assert!(!text.contains("@here"), "{text}");
        assert_eq!(p["link_names"], json!(false));
        assert_eq!(p["parse"], json!("none"));
    }

    #[test]
    fn im_is_direct_and_channels_need_a_mention() {
        let im = json!({ "type": "message", "user": "U1", "channel": "D1", "channel_type": "im", "text": "hi" });
        assert!(read_event(&im, "UBOT").unwrap().is_direct);
        let ch = json!({ "type": "message", "user": "U1", "channel": "C1", "channel_type": "channel", "text": "hi" });
        let c = read_event(&ch, "UBOT").unwrap();
        assert!(!c.is_direct && !c.mentions_bot);
        let men = json!({ "type": "message", "user": "U1", "channel": "C1", "channel_type": "channel", "text": "<@UBOT> hi" });
        let m = read_event(&men, "UBOT").unwrap();
        assert!(m.mentions_bot);
        assert_eq!(m.text, "hi");
    }

    #[test]
    fn bot_and_subtype_messages_are_ignored() {
        let bot = json!({ "type": "message", "user": "U1", "channel": "D1", "bot_id": "B1", "text": "x" });
        assert!(read_event(&bot, "UBOT").is_none());
        let sub = json!({ "type": "message", "user": "U1", "channel": "D1", "subtype": "bot_message", "text": "x" });
        assert!(read_event(&sub, "UBOT").is_none());
    }
}
