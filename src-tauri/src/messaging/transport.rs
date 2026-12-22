//! Network plumbing shared by every messaging connector.
//!
//! * One rustls configuration with an explicit crypto provider, so no
//!   connector depends on a process-wide default being installed first.
//! * HTTP clients come from `crate::net::client_builder()`, so the app's proxy
//!   setting applies to every REST call. They never follow a redirect: a
//!   request goes only to the address the connector built, and a 3xx answer
//!   fails it with [`REDIRECT_REFUSED`]. WebSocket handshakes never follow one
//!   either (anything but 101 fails).
//! * Raw sockets (WebSocket, IMAP, SMTP) are dialed through [`dial`], which
//!   uses `crate::net::connect_tcp`: through the configured proxy, or not at
//!   all, never directly around it. Loopback destinations are always direct.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use tokio::net::TcpStream;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

pub use crate::net::{is_loopback_host, Reach};

/// WebSocket stream type returned by [`ws_connect`].
pub type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

const DIAL_TIMEOUT: Duration = Duration::from_secs(15);

static TLS: Lazy<Arc<ClientConfig>> = Lazy::new(|| {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("aws-lc-rs default provider supports the safe default TLS versions")
    .with_root_certificates(roots)
    .with_no_client_auth();
    Arc::new(config)
});

/// The shared client TLS configuration (aws-lc-rs provider, Mozilla roots,
/// normal hostname verification).
pub fn tls_config() -> Arc<ClientConfig> {
    TLS.clone()
}

/// Why a connector request that met a redirect failed.
pub const REDIRECT_REFUSED: &str = "the server answered with a redirect, which chat \
     connections never follow; enter the address the server answers on directly";

/// Redirect policy of every connector client: no hop is followed, to any address.
fn refuse_redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| attempt.error(REDIRECT_REFUSED))
}

/// Built clients by (timeout, user agent), with the proxy they were built for.
type ClientCache = HashMap<(u64, Option<&'static str>), (Option<String>, reqwest::Client)>;
static CLIENTS: Lazy<Mutex<ClientCache>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// An HTTP client for a connector, built through the app-wide proxy factory.
/// Clients are reused, and rebuilt whenever the proxy setting has changed.
pub fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    http_client_with(timeout_secs, None)
}

/// [`http_client`] with a specific User-Agent.
pub fn http_client_with(
    timeout_secs: u64,
    user_agent: Option<&'static str>,
) -> Result<reqwest::Client, String> {
    let proxy = crate::net::proxy_url();
    let key = (timeout_secs, user_agent);
    let mut cache = CLIENTS.lock();
    if let Some((built_for, c)) = cache.get(&key) {
        if *built_for == proxy {
            return Ok(c.clone());
        }
    }
    let mut b = crate::net::client_builder()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(refuse_redirects());
    if let Some(ua) = user_agent {
        b = b.user_agent(ua);
    }
    let c = b
        .build()
        .map_err(|e| format!("http client build failed: {}", e.without_url()))?;
    cache.insert(key, (proxy, c.clone()));
    Ok(c)
}

/// Largest JSON body a connector reads (a Matrix sync can be large).
pub const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;

/// Response readers that stop at a byte limit, so a hostile or broken server
/// cannot make a connector buffer an unbounded body.
pub trait CappedBody {
    /// Parse a JSON body of at most [`MAX_JSON_BYTES`]. Errors name `what`
    /// and never carry the request URL.
    fn json_capped<T: serde::de::DeserializeOwned>(
        self,
        what: &'static str,
    ) -> impl std::future::Future<Output = Result<T, String>> + Send;
    /// The start of an error body, for status messages. Never fails.
    fn error_text(self) -> impl std::future::Future<Output = String> + Send;
}

impl CappedBody for reqwest::Response {
    async fn json_capped<T: serde::de::DeserializeOwned>(
        self,
        what: &'static str,
    ) -> Result<T, String> {
        crate::net::read_json_capped(self, MAX_JSON_BYTES)
            .await
            .map_err(|e| super::scrub(&format!("{what}: {e:#}"), &[]))
    }

    async fn error_text(self) -> String {
        crate::net::read_text_capped(self, crate::net::ERROR_BODY_BYTES).await
    }
}

fn check_host(host: &str) -> Result<(), String> {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    if h.is_empty() || h.len() > 255 || h.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid host name".into());
    }
    Ok(())
}

/// Open a TCP connection to `host:port` within `reach`. With a proxy
/// configured the connection is tunnelled through it, or this fails; it never
/// falls back to a direct connection. Loopback hosts are dialed directly.
pub async fn dial(host: &str, port: u16, reach: Reach) -> Result<TcpStream, String> {
    check_host(host)?;
    let tcp = tokio::time::timeout(DIAL_TIMEOUT, crate::net::connect_tcp(host, port, reach))
        .await
        .map_err(|_| format!("connect {host}:{port} timed out"))?
        .map_err(|e| format!("connect {host}:{port} failed: {e}"))?;
    let _ = tcp.set_nodelay(true);
    Ok(tcp)
}

/// WebSocket limits: no frame or message larger than [`MAX_JSON_BYTES`] is
/// buffered.
fn ws_limits() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
    tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
        max_message_size: Some(MAX_JSON_BYTES),
        max_frame_size: Some(MAX_JSON_BYTES),
        ..Default::default()
    }
}

/// Connect a WebSocket (`wss://`, or `ws://` to loopback only) through
/// [`dial`] with the shared TLS configuration. `reach` is [`Reach::Public`]
/// for URLs a platform handed out, [`Reach::Lan`] for a server the user set up.
pub async fn ws_connect(url: &str, reach: Reach) -> Result<WsStream, String> {
    let parsed = url::Url::parse(url).map_err(|_| "invalid websocket url".to_string())?;
    let tls = match parsed.scheme() {
        "wss" => true,
        "ws" => false,
        _ => return Err("websocket url must be wss://".into()),
    };
    let host = parsed
        .host_str()
        .ok_or_else(|| "websocket url has no host".to_string())?
        .to_string();
    if !tls && !is_loopback_host(&host) {
        return Err("refusing an unencrypted websocket to a remote host".into());
    }
    let port = parsed.port().unwrap_or(if tls { 443 } else { 80 });
    let tcp = dial(&host, port, reach).await?;
    let connector = tokio_tungstenite::Connector::Rustls(tls_config());
    let (ws, _resp) = tokio::time::timeout(
        Duration::from_secs(20),
        tokio_tungstenite::client_async_tls_with_config(
            url,
            tcp,
            Some(ws_limits()),
            Some(connector),
        ),
    )
    .await
    .map_err(|_| "websocket handshake timed out".to_string())?
    .map_err(|e| format!("websocket handshake failed: {e}"))?;
    Ok(ws)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn loopback_detection() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("chat.localhost"));
        assert!(!is_loopback_host("discord.com"));
        assert!(!is_loopback_host("10.0.0.5"));
    }

    #[test]
    fn tls_config_builds_without_a_process_default() {
        // Building must not depend on a process-level provider.
        let cfg = tls_config();
        assert!(Arc::strong_count(&cfg) >= 1);
    }

    #[tokio::test]
    async fn dial_reaches_loopback_directly_even_with_a_proxy() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut c, _) = l.accept().await.unwrap();
            let mut b = [0u8; 4];
            c.read_exact(&mut b).await.unwrap();
            c.write_all(&b).await.unwrap();
        });
        crate::net::set_proxy(Some("socks5h://127.0.0.1:1".into()));
        let mut s = dial("127.0.0.1", port, Reach::Lan).await.unwrap();
        crate::net::set_proxy(None);
        s.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        s.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
    }

    #[tokio::test]
    async fn dial_goes_through_the_proxy_and_never_around_it() {
        let (proxy, asked) = crate::net::test_support::fake_socks().await;
        crate::net::set_proxy(Some(proxy));
        // The fake proxy refuses every tunnel: the dial must fail, not connect
        // directly, and the name must have been sent to the proxy unresolved.
        let e = dial("imap.example.com", 993, Reach::Lan).await.unwrap_err();
        crate::net::set_proxy(None);
        assert!(e.contains("imap.example.com:993"), "{e}");
        assert_eq!(asked.lock().unwrap().as_slice(), ["imap.example.com"]);
    }

    #[tokio::test]
    async fn platform_urls_may_not_reach_the_local_network() {
        let e = dial("10.0.0.5", 443, Reach::Public).await.unwrap_err();
        assert!(e.contains("private"), "{e}");
    }

    #[tokio::test]
    async fn bodies_are_read_within_a_cap() {
        use crate::net::test_support::{response, FakeServer};
        let big = vec![b' '; MAX_JSON_BYTES + 1];
        let server = FakeServer::start(move |req| {
            if req.starts_with("GET /big") {
                response("200 OK", &big)
            } else {
                response("200 OK", br#"{"ok":true}"#)
            }
        })
        .await;
        let c = http_client(10).unwrap();
        let base = format!("http://127.0.0.1:{}", server.port);
        let small = c.get(format!("{base}/ok")).send().await.unwrap();
        let v: serde_json::Value = small.json_capped("ok").await.unwrap();
        assert_eq!(v["ok"], true);
        let resp = c
            .get(format!("{base}/big/bot123456:AAEsecretTokenValue"))
            .send()
            .await
            .unwrap();
        let e = resp
            .json_capped::<serde_json::Value>("big")
            .await
            .unwrap_err();
        assert!(e.starts_with("big:"), "{e}");
        assert!(!e.contains("AAEsecretTokenValue"), "{e}");
    }

    #[tokio::test]
    async fn websocket_messages_are_read_within_a_cap() {
        use futures::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (c, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(c).await.unwrap();
            ws.send(Message::Text("small".into())).await.unwrap();
            let _ = ws
                .send(Message::Binary(vec![0u8; MAX_JSON_BYTES + 1]))
                .await;
        });
        let mut ws = ws_connect(&format!("ws://127.0.0.1:{port}/"), Reach::Lan)
            .await
            .unwrap();
        let first = ws.next().await.unwrap().unwrap();
        assert_eq!(first, Message::Text("small".into()));
        let big = ws.next().await;
        assert!(
            matches!(big, Some(Err(_))),
            "an oversized message must fail, not be buffered"
        );
    }

    #[tokio::test]
    async fn redirects_are_never_followed() {
        use crate::net::test_support::{response, FakeServer};
        // Where a hostile server would send the request.
        let inside = FakeServer::start(|_| response("200 OK", b"{}")).await;
        let to = format!("http://127.0.0.1:{}/admin", inside.port);
        let server = FakeServer::start(move |req| {
            if req.starts_with("GET /ok") {
                response("200 OK", br#"{"ok":true}"#)
            } else if req.starts_with("GET /same") {
                response("302 Found\r\nLocation: /ok", b"")
            } else if req.starts_with("PUT ") {
                response(&format!("307 Temporary Redirect\r\nLocation: {to}"), b"")
            } else {
                response(&format!("302 Found\r\nLocation: {to}"), b"")
            }
        })
        .await;
        let base = format!("http://127.0.0.1:{}", server.port);
        for timeout in [10, 30] {
            let c = http_client(timeout).unwrap();
            let away = c.get(format!("{base}/away")).send().await.unwrap_err();
            assert!(away.is_redirect(), "{away}");
            let msg = crate::messaging::net_err("sync error", away);
            assert!(msg.contains(REDIRECT_REFUSED), "{msg}");
            assert!(!msg.contains(&inside.port.to_string()), "{msg}");
            let body = serde_json::json!({ "message": "hi" });
            let put = c.put(format!("{base}/send")).json(&body).send().await;
            assert!(put.unwrap_err().is_redirect());
            // Not even a hop to the same server is followed.
            let same = c.get(format!("{base}/same")).send().await;
            assert!(same.unwrap_err().is_redirect());
        }
        let ua = http_client_with(10, Some("test-agent")).unwrap();
        assert!(ua
            .get(format!("{base}/away"))
            .send()
            .await
            .unwrap_err()
            .is_redirect());
        assert!(inside.requests().is_empty(), "{:?}", inside.requests());
        assert!(!server.requests().iter().any(|r| r.starts_with("GET /ok")));
        // A direct answer still works.
        let ok = http_client(10)
            .unwrap()
            .get(format!("{base}/ok"))
            .send()
            .await
            .unwrap();
        let v: serde_json::Value = ok.json_capped("ok").await.unwrap();
        assert_eq!(v["ok"], true);
    }

    #[tokio::test]
    async fn websocket_handshakes_never_follow_a_redirect() {
        use crate::net::test_support::{response, FakeServer};
        let inside = FakeServer::start(|_| response("200 OK", b"")).await;
        let to = format!("ws://127.0.0.1:{}/", inside.port);
        let server =
            FakeServer::start(move |_| response(&format!("302 Found\r\nLocation: {to}"), b""))
                .await;
        let e = ws_connect(&format!("ws://127.0.0.1:{}/", server.port), Reach::Lan)
            .await
            .unwrap_err();
        assert!(e.contains("handshake failed"), "{e}");
        assert_eq!(server.requests().len(), 1);
        assert!(inside.requests().is_empty());
    }

    #[tokio::test]
    async fn ws_connect_refuses_plain_remote() {
        let e = ws_connect("ws://example.com/socket", Reach::Public)
            .await
            .unwrap_err();
        assert!(e.contains("unencrypted"), "{e}");
        assert!(ws_connect("https://example.com", Reach::Public)
            .await
            .is_err());
    }
}
