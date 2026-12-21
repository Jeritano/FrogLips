//! Network plumbing shared by every messaging connector.
//!
//! * One rustls configuration with an explicit crypto provider, so no
//!   connector depends on a process-wide default being installed first.
//! * HTTP clients come from `crate::net::client_builder()`, so the app's proxy
//!   setting applies to every REST call.
//! * Raw sockets (WebSocket, IMAP, SMTP) are dialed through [`dial`], which
//!   tunnels through the configured proxy (SOCKS5 or HTTP CONNECT) or refuses
//!   to connect. Loopback destinations are always dialed directly.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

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
    let mut b = crate::net::client_builder().timeout(Duration::from_secs(timeout_secs));
    if let Some(ua) = user_agent {
        b = b.user_agent(ua);
    }
    let c = b
        .build()
        .map_err(|e| format!("http client build failed: {}", e.without_url()))?;
    cache.insert(key, (proxy, c.clone()));
    Ok(c)
}

/// True for destinations that never go through the proxy (the local machine).
pub fn is_loopback_host(host: &str) -> bool {
    let h = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h.parse::<IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

fn bare_host(host: &str) -> &str {
    host.trim_start_matches('[').trim_end_matches(']')
}

fn check_host(host: &str) -> Result<(), String> {
    let h = bare_host(host);
    if h.is_empty() || h.len() > 255 || h.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid host name".into());
    }
    Ok(())
}

async fn direct(host: &str, port: u16) -> Result<TcpStream, String> {
    let tcp = TcpStream::connect((bare_host(host), port))
        .await
        .map_err(|e| format!("connect {host}:{port} failed: {e}"))?;
    let _ = tcp.set_nodelay(true);
    Ok(tcp)
}

/// Open a TCP connection to `host:port`. With a proxy configured the
/// connection is tunnelled through it, or this fails; it never falls back to
/// a direct connection. Loopback hosts are dialed directly.
pub async fn dial(host: &str, port: u16) -> Result<TcpStream, String> {
    check_host(host)?;
    let fut = async {
        if is_loopback_host(host) {
            return direct(host, port).await;
        }
        match crate::net::proxy_url() {
            None => direct(host, port).await,
            Some(proxy) => via_proxy(&proxy, host, port).await,
        }
    };
    tokio::time::timeout(DIAL_TIMEOUT, fut)
        .await
        .map_err(|_| format!("connect {host}:{port} timed out"))?
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn via_proxy(proxy: &str, host: &str, port: u16) -> Result<TcpStream, String> {
    let refuse = |why: &str| {
        format!("{why}; the connection was not made directly because a proxy is set in Privacy settings")
    };
    let u = url::Url::parse(proxy).map_err(|_| refuse("the proxy URL is invalid"))?;
    let phost = u
        .host_str()
        .ok_or_else(|| refuse("the proxy URL has no host"))?
        .to_string();
    let pport = u
        .port()
        .ok_or_else(|| refuse("the proxy URL has no port"))?;
    let creds = if u.username().is_empty() {
        None
    } else {
        Some((
            pct_decode(u.username()),
            pct_decode(u.password().unwrap_or("")),
        ))
    };
    match u.scheme() {
        "socks5" | "socks5h" | "http" => {}
        other => {
            return Err(refuse(&format!(
                "chat channels can't tunnel through a {other}:// proxy (use socks5h:// or http://)"
            )))
        }
    }
    let mut s = direct(&phost, pport)
        .await
        .map_err(|e| refuse(&format!("proxy unreachable ({e})")))?;
    match u.scheme() {
        "http" => http_connect(&mut s, host, port, creds.as_ref()).await?,
        _ => socks5_connect(&mut s, host, port, creds.as_ref()).await?,
    }
    Ok(s)
}

fn io_err(e: std::io::Error) -> String {
    format!("proxy connection failed: {e}")
}

/// RFC 1928 CONNECT (with RFC 1929 username/password when configured). The
/// destination name is sent to the proxy unresolved, so DNS happens there.
pub async fn socks5_connect<S>(
    s: &mut S,
    host: &str,
    port: u16,
    creds: Option<&(String, String)>,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let methods: &[u8] = if creds.is_some() {
        &[0x00, 0x02]
    } else {
        &[0x00]
    };
    let mut hello = vec![0x05, methods.len() as u8];
    hello.extend_from_slice(methods);
    s.write_all(&hello).await.map_err(io_err)?;
    let mut rep = [0u8; 2];
    s.read_exact(&mut rep).await.map_err(io_err)?;
    if rep[0] != 0x05 {
        return Err("the proxy is not a SOCKS5 proxy".into());
    }
    match rep[1] {
        0x00 => {}
        0x02 => {
            let (user, pass) = creds.ok_or("the SOCKS5 proxy asked for a password")?;
            if user.len() > 255 || pass.len() > 255 {
                return Err("proxy username or password is too long".into());
            }
            let mut auth = vec![0x01, user.len() as u8];
            auth.extend_from_slice(user.as_bytes());
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass.as_bytes());
            s.write_all(&auth).await.map_err(io_err)?;
            let mut ar = [0u8; 2];
            s.read_exact(&mut ar).await.map_err(io_err)?;
            if ar[1] != 0x00 {
                return Err("the SOCKS5 proxy rejected the username/password".into());
            }
        }
        _ => return Err("the SOCKS5 proxy accepted none of the offered login methods".into()),
    }
    let h = bare_host(host);
    let mut req = vec![0x05, 0x01, 0x00];
    match h.parse::<IpAddr>() {
        Ok(IpAddr::V4(a)) => {
            req.push(0x01);
            req.extend_from_slice(&a.octets());
        }
        Ok(IpAddr::V6(a)) => {
            req.push(0x04);
            req.extend_from_slice(&a.octets());
        }
        Err(_) => {
            if h.is_empty() || h.len() > 255 {
                return Err("invalid host name".into());
            }
            req.push(0x03);
            req.push(h.len() as u8);
            req.extend_from_slice(h.as_bytes());
        }
    }
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.map_err(io_err)?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await.map_err(io_err)?;
    if head[0] != 0x05 {
        return Err("the proxy sent an invalid SOCKS5 reply".into());
    }
    if head[1] != 0x00 {
        let why = match head[1] {
            0x01 => "general failure",
            0x02 => "not allowed by the proxy's rules",
            0x03 => "network unreachable",
            0x04 => "host unreachable",
            0x05 => "connection refused",
            0x06 => "TTL expired",
            0x07 => "command not supported",
            0x08 => "address type not supported",
            _ => "unknown error",
        };
        return Err(format!("the proxy could not reach {h}:{port} ({why})"));
    }
    let skip = match head[3] {
        0x01 => 4,
        0x04 => 16,
        0x03 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l).await.map_err(io_err)?;
            l[0] as usize
        }
        _ => return Err("the proxy sent an invalid SOCKS5 reply".into()),
    };
    let mut rest = vec![0u8; skip + 2];
    s.read_exact(&mut rest).await.map_err(io_err)?;
    Ok(())
}

/// HTTP CONNECT tunnel. Reads the proxy's reply head one byte at a time so no
/// tunnelled bytes are consumed.
pub async fn http_connect<S>(
    s: &mut S,
    host: &str,
    port: u16,
    creds: Option<&(String, String)>,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    use base64::Engine;
    let h = bare_host(host);
    let authority = if h.contains(':') {
        format!("[{h}]:{port}")
    } else {
        format!("{h}:{port}")
    };
    let mut req = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some((u, p)) = creds {
        let b = base64::engine::general_purpose::STANDARD.encode(format!("{u}:{p}"));
        req.push_str(&format!("Proxy-Authorization: Basic {b}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.map_err(io_err)?;
    let mut head = Vec::with_capacity(256);
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err("the proxy sent an oversized reply".into());
        }
        s.read_exact(&mut b).await.map_err(io_err)?;
        head.push(b[0]);
    }
    let text = String::from_utf8_lossy(&head);
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .unwrap_or("");
    if status != "200" {
        return Err(format!(
            "the proxy refused the tunnel to {h}:{port} (status {status})"
        ));
    }
    Ok(())
}

/// Connect a WebSocket (`wss://`, or `ws://` to loopback only) through
/// [`dial`] with the shared TLS configuration.
pub async fn ws_connect(url: &str) -> Result<WsStream, String> {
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
    let tcp = dial(&host, port).await?;
    let connector = tokio_tungstenite::Connector::Rustls(tls_config());
    let (ws, _resp) = tokio::time::timeout(
        Duration::from_secs(20),
        tokio_tungstenite::client_async_tls_with_config(url, tcp, None, Some(connector)),
    )
    .await
    .map_err(|_| "websocket handshake timed out".to_string())?
    .map_err(|e| format!("websocket handshake failed: {e}"))?;
    Ok(ws)
}

#[cfg(test)]
mod tests {
    use super::*;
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

    #[test]
    fn pct_decode_handles_escapes() {
        assert_eq!(pct_decode("a%40b"), "a@b");
        assert_eq!(pct_decode("plain"), "plain");
        assert_eq!(pct_decode("bad%zz"), "bad%zz");
        assert_eq!(pct_decode("tail%4"), "tail%4");
    }

    /// Minimal SOCKS5 server: no-auth, CONNECT by domain, then echo.
    async fn fake_socks5(l: TcpListener) -> (String, u16) {
        let (mut c, _) = l.accept().await.unwrap();
        let mut g = [0u8; 3];
        c.read_exact(&mut g).await.unwrap();
        assert_eq!(g, [5, 1, 0]);
        c.write_all(&[5, 0]).await.unwrap();
        let mut h = [0u8; 4];
        c.read_exact(&mut h).await.unwrap();
        assert_eq!(h[..2], [5, 1]);
        assert_eq!(h[3], 3, "destination must be sent as a name (remote DNS)");
        let mut l1 = [0u8; 1];
        c.read_exact(&mut l1).await.unwrap();
        let mut name = vec![0u8; l1[0] as usize];
        c.read_exact(&mut name).await.unwrap();
        let mut p = [0u8; 2];
        c.read_exact(&mut p).await.unwrap();
        c.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
        let mut buf = [0u8; 4];
        c.read_exact(&mut buf).await.unwrap();
        c.write_all(&buf).await.unwrap();
        (String::from_utf8(name).unwrap(), u16::from_be_bytes(p))
    }

    #[tokio::test]
    async fn socks5_handshake_sends_name_and_tunnels() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let server = tokio::spawn(fake_socks5(l));
        let mut s = TcpStream::connect(addr).await.unwrap();
        socks5_connect(&mut s, "imap.example.com", 993, None)
            .await
            .unwrap();
        s.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        s.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
        let (name, port) = server.await.unwrap();
        assert_eq!(name, "imap.example.com");
        assert_eq!(port, 993);
    }

    #[tokio::test]
    async fn socks5_reports_refusal() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut c, _) = l.accept().await.unwrap();
            let mut g = [0u8; 3];
            c.read_exact(&mut g).await.unwrap();
            c.write_all(&[5, 0]).await.unwrap();
            let mut buf = [0u8; 64];
            let _ = c.read(&mut buf).await;
            c.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
        });
        let mut s = TcpStream::connect(addr).await.unwrap();
        let e = socks5_connect(&mut s, "example.com", 443, None)
            .await
            .unwrap_err();
        assert!(e.contains("refused"), "{e}");
    }

    #[tokio::test]
    async fn http_connect_accepts_200_and_rejects_others() {
        for (status, ok) in [("200 Connection established", true), ("407 Auth", false)] {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = l.local_addr().unwrap();
            let reply = format!("HTTP/1.1 {status}\r\n\r\n");
            tokio::spawn(async move {
                let (mut c, _) = l.accept().await.unwrap();
                let mut got = Vec::new();
                let mut b = [0u8; 1];
                while !got.ends_with(b"\r\n\r\n") {
                    c.read_exact(&mut b).await.unwrap();
                    got.push(b[0]);
                }
                assert!(String::from_utf8_lossy(&got).starts_with("CONNECT smtp.example.com:465 "));
                c.write_all(reply.as_bytes()).await.unwrap();
            });
            let mut s = TcpStream::connect(addr).await.unwrap();
            let r = http_connect(&mut s, "smtp.example.com", 465, None).await;
            assert_eq!(r.is_ok(), ok, "{r:?}");
        }
    }

    #[tokio::test]
    async fn ws_connect_refuses_plain_remote() {
        let e = ws_connect("ws://example.com/socket").await.unwrap_err();
        assert!(e.contains("unencrypted"), "{e}");
        assert!(ws_connect("https://example.com").await.is_err());
    }
}
