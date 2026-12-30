//! Raw TCP that obeys the proxy setting, and a SOCKS5 relay on loopback that
//! puts a program which cannot check its own connections (the browser tool's
//! Chrome) behind the same checks as the web tools.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use futures::future::BoxFuture;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use super::{proxy_label, route_public, Route};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Tunnels one relay keeps open at once.
const MAX_TUNNELS: usize = 64;
/// Longest proxy reply header accepted.
const MAX_PROXY_REPLY: usize = 8 * 1024;

/// A TCP connection to `host:port` within `reach`: to the checked address, or
/// through the proxy while one is set. Loopback is always direct. Callers that
/// check where a route lands first use [`super::route_to`] and
/// [`connect_route`].
#[cfg(test)]
pub async fn connect_tcp(host: &str, port: u16, reach: super::Reach) -> Result<TcpStream, String> {
    let route = super::route_to(host, port, reach)
        .await
        .map_err(|e| e.to_string())?;
    connect_route(host, port, &route).await
}

/// Error unless raw connections can be made through the active proxy. Only
/// `https://` proxies cannot: they carry web requests only.
#[cfg_attr(not(feature = "browser-automation"), allow(dead_code))]
pub fn check_tunnel_proxy() -> Result<(), String> {
    let Some(proxy) = super::proxy_url() else {
        return Ok(());
    };
    match url::Url::parse(&proxy).map(|u| u.scheme().to_string()) {
        Ok(s) if matches!(s.as_str(), "socks5" | "socks5h" | "http") => Ok(()),
        _ => Err(web_only(&proxy)),
    }
}

fn web_only(proxy: &str) -> String {
    format!(
        "the proxy {} can only carry web requests. Use a socks5h:// or http:// proxy in the \
         Privacy panel for this feature",
        proxy_label(proxy)
    )
}

/// Where a tunnel through a proxy should lead.
enum Target<'a> {
    Addr(SocketAddr),
    Name(&'a str, u16),
}

/// Connect the way `route` (from [`super::route_to`]) allows: its addresses only,
/// and never around the proxy it was checked with.
pub(crate) async fn connect_route(
    host: &str,
    port: u16,
    route: &Route,
) -> Result<TcpStream, String> {
    let local = !route.addrs.is_empty() && route.addrs.iter().all(|a| a.ip().is_loopback());
    let proxy = match route.proxy.as_deref() {
        Some(p) if !local => p,
        _ => return connect_first(&route.addrs).await,
    };
    if route.addrs.is_empty() {
        let name = super::bare_host(host);
        if !plain_hostname(&name) {
            return Err(format!("'{host}' is not a valid host name"));
        }
        return via_proxy(proxy, &Target::Name(&name, port)).await;
    }
    let mut last = String::new();
    for addr in &route.addrs {
        match via_proxy(proxy, &Target::Addr(*addr)).await {
            Ok(s) => return Ok(s),
            Err(e) => last = e,
        }
    }
    Err(last)
}

async fn connect_first(addrs: &[SocketAddr]) -> Result<TcpStream, String> {
    let mut last = format!("no address to connect to ({} given)", addrs.len());
    for addr in addrs {
        match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(s)) => return Ok(s),
            Ok(Err(e)) => last = format!("could not connect to {addr}: {e}"),
            Err(_) => last = format!("connecting to {addr} timed out"),
        }
    }
    Err(last)
}

/// An IP address written as a name, with or without IPv6 brackets.
fn address_literal(name: &str) -> Option<IpAddr> {
    let bare = name
        .strip_prefix('[')
        .and_then(|n| n.strip_suffix(']'))
        .unwrap_or(name);
    bare.parse().ok()
}

/// Letters, digits, dots, dashes and underscores: nothing a proxy request
/// line could be bent with.
fn plain_hostname(h: &str) -> bool {
    !h.is_empty()
        && h.len() <= 253
        && h.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

async fn via_proxy(proxy: &str, target: &Target<'_>) -> Result<TcpStream, String> {
    let label = proxy_label(proxy);
    let url = url::Url::parse(proxy).map_err(|_| format!("the proxy {label} is not valid"))?;
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return Err(format!("the proxy {label} is not valid"));
    };
    let host = host.trim_matches(['[', ']']).to_string();
    let open = async {
        let mut s = TcpStream::connect((host.as_str(), port))
            .await
            .map_err(|_| format!("the proxy {label} is not answering"))?;
        match url.scheme() {
            "socks5" | "socks5h" => socks5_connect(&mut s, &url, target).await?,
            "http" => http_connect(&mut s, &url, target).await?,
            _ => return Err(web_only(proxy)),
        }
        Ok(s)
    };
    tokio::time::timeout(CONNECT_TIMEOUT, open)
        .await
        .map_err(|_| format!("the proxy {label} did not answer in time"))?
}

/// The user name and password in a proxy URL, decoded.
fn credentials(url: &url::Url) -> Option<(Vec<u8>, Vec<u8>)> {
    if url.username().is_empty() && url.password().is_none() {
        return None;
    }
    let pass = url.password().map(percent_decode).unwrap_or_default();
    Some((percent_decode(url.username()), pass))
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = b
            .get(i + 1..i + 3)
            .and_then(|h| std::str::from_utf8(h).ok());
        match (b[i], hex.and_then(|h| u8::from_str_radix(h, 16).ok())) {
            (b'%', Some(v)) => {
                out.push(v);
                i += 3;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

fn io_text(e: std::io::Error) -> String {
    format!("the proxy connection failed: {e}")
}

async fn socks5_connect<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
    proxy: &url::Url,
    target: &Target<'_>,
) -> Result<(), String> {
    let creds = credentials(proxy);
    let hello: &[u8] = if creds.is_some() {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    };
    s.write_all(hello).await.map_err(io_text)?;
    let mut pick = [0u8; 2];
    s.read_exact(&mut pick).await.map_err(io_text)?;
    match (pick, &creds) {
        ([5, 0], _) => {}
        ([5, 2], Some((user, pass))) => {
            if user.len() > 255 || pass.len() > 255 {
                return Err("the proxy user name or password is too long".into());
            }
            let mut msg = vec![1, user.len() as u8];
            msg.extend_from_slice(user);
            msg.push(pass.len() as u8);
            msg.extend_from_slice(pass);
            s.write_all(&msg).await.map_err(io_text)?;
            let mut status = [0u8; 2];
            s.read_exact(&mut status).await.map_err(io_text)?;
            if status[1] != 0 {
                return Err("the proxy did not accept its user name and password".into());
            }
        }
        _ => return Err("the proxy asks for a sign-in Froglips does not support".into()),
    }
    let mut req = vec![5, 1, 0];
    match target {
        Target::Addr(SocketAddr::V4(a)) => {
            req.push(1);
            req.extend_from_slice(&a.ip().octets());
            req.extend_from_slice(&a.port().to_be_bytes());
        }
        Target::Addr(SocketAddr::V6(a)) => {
            req.push(4);
            req.extend_from_slice(&a.ip().octets());
            req.extend_from_slice(&a.port().to_be_bytes());
        }
        Target::Name(name, port) => {
            req.extend_from_slice(&[3, name.len() as u8]);
            req.extend_from_slice(name.as_bytes());
            req.extend_from_slice(&port.to_be_bytes());
        }
    }
    s.write_all(&req).await.map_err(io_text)?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await.map_err(io_text)?;
    if head[0] != 5 {
        return Err("the proxy gave an answer that is not SOCKS5".into());
    }
    if head[1] != 0 {
        return Err(format!(
            "the proxy could not open the connection ({})",
            socks_reply_text(head[1])
        ));
    }
    let skip = match head[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut n = [0u8; 1];
            s.read_exact(&mut n).await.map_err(io_text)?;
            n[0] as usize
        }
        _ => return Err("the proxy gave an answer that is not SOCKS5".into()),
    };
    let mut rest = vec![0u8; skip + 2];
    s.read_exact(&mut rest).await.map_err(io_text)?;
    Ok(())
}

fn socks_reply_text(code: u8) -> &'static str {
    match code {
        2 => "not allowed by the proxy",
        3 => "network unreachable",
        4 => "host unreachable",
        5 => "connection refused",
        6 => "timed out",
        _ => "proxy failure",
    }
}

async fn http_connect<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
    proxy: &url::Url,
    target: &Target<'_>,
) -> Result<(), String> {
    let authority = match target {
        Target::Addr(a) => a.to_string(),
        Target::Name(name, port) => format!("{name}:{port}"),
    };
    let mut req = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some((user, pass)) = credentials(proxy) {
        let mut pair = user;
        pair.push(b':');
        pair.extend_from_slice(&pass);
        let token = base64::engine::general_purpose::STANDARD.encode(pair);
        req.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.map_err(io_text)?;
    // Byte by byte, so nothing after the header is taken from the tunnel.
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= MAX_PROXY_REPLY {
            return Err("the proxy reply is too long".into());
        }
        s.read_exact(&mut byte).await.map_err(io_text)?;
        head.push(byte[0]);
    }
    let line = String::from_utf8_lossy(head.split(|b| *b == b'\r').next().unwrap_or_default())
        .into_owned();
    let mut words = line.split_whitespace();
    match (words.next(), words.next()) {
        (Some(v), Some("200")) if v.starts_with("HTTP/1.") => Ok(()),
        _ => Err(format!("the proxy refused the connection ({line})")),
    }
}

type Dial = Arc<dyn Fn(String, u16) -> BoxFuture<'static, Result<TcpStream, String>> + Send + Sync>;

/// A SOCKS5 server on 127.0.0.1 for one program. Each connection it is asked
/// for is checked like a web-tool request (public addresses, allowed ports)
/// and made the way that check allows. One port of this Mac may be open as
/// well, for a web app a person allowed. Dropping it closes every tunnel.
pub struct Relay {
    port: u16,
    task: tokio::task::JoinHandle<()>,
}

impl Relay {
    #[cfg_attr(not(feature = "browser-automation"), allow(dead_code))]
    pub async fn start(
        port_allowed: fn(u16) -> bool,
        app_port: Option<u16>,
    ) -> std::io::Result<Self> {
        Self::serve(Arc::new(move |host, port| {
            Box::pin(async move {
                if app_port == Some(port) {
                    if let Some(route) = super::route_this_mac(&host, port) {
                        return connect_route(&host, port, &route).await;
                    }
                }
                if !port_allowed(port) {
                    return Err(format!("destination port {port} is not allowed"));
                }
                let route = route_public(&host, port).await.map_err(|e| e.to_string())?;
                connect_route(&host, port, &route).await
            })
        }))
        .await
    }

    #[cfg_attr(not(feature = "browser-automation"), allow(dead_code))]
    pub fn port(&self) -> u16 {
        self.port
    }

    async fn serve(dial: Dial) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let task = tokio::spawn(async move {
            // Owned here, so aborting this task ends every tunnel with it.
            let mut tunnels = JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => match accepted {
                        Ok((client, _)) if tunnels.len() < MAX_TUNNELS => {
                            tunnels.spawn(tunnel(client, dial.clone()));
                        }
                        Ok(_) => {}
                        Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                    },
                    Some(_) = tunnels.join_next(), if !tunnels.is_empty() => {}
                }
            }
        });
        Ok(Self { port, task })
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

const SOCKS_OK: u8 = 0;
const SOCKS_NOT_ALLOWED: u8 = 2;
const SOCKS_UNREACHABLE: u8 = 4;
const SOCKS_BAD_COMMAND: u8 = 7;
const SOCKS_BAD_ADDRESS: u8 = 8;

fn socks_reply(code: u8) -> [u8; 10] {
    [5, code, 0, 1, 0, 0, 0, 0, 0, 0]
}

async fn tunnel(mut client: TcpStream, dial: Dial) {
    let Ok(Ok(Some((host, port)))) =
        tokio::time::timeout(HANDSHAKE_TIMEOUT, read_connect(&mut client)).await
    else {
        return;
    };
    let code = match tokio::time::timeout(CONNECT_TIMEOUT * 2, dial(host, port)).await {
        Ok(Ok(mut upstream)) => {
            if client.write_all(&socks_reply(SOCKS_OK)).await.is_ok() {
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            }
            return;
        }
        Ok(Err(_)) => SOCKS_NOT_ALLOWED,
        Err(_) => SOCKS_UNREACHABLE,
    };
    let _ = client.write_all(&socks_reply(code)).await;
}

/// Read one SOCKS5 CONNECT request. `None` when it was refused here.
async fn read_connect(s: &mut TcpStream) -> std::io::Result<Option<(String, u16)>> {
    let mut hello = [0u8; 2];
    s.read_exact(&mut hello).await?;
    if hello[0] != 5 {
        return Ok(None);
    }
    let mut methods = vec![0u8; hello[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xff]).await?;
        return Ok(None);
    }
    s.write_all(&[5, 0]).await?;
    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        3 => {
            let mut n = [0u8; 1];
            s.read_exact(&mut n).await?;
            let mut name = vec![0u8; n[0] as usize];
            s.read_exact(&mut name).await?;
            // Chrome sends address literals as names too; they get the
            // address rules like any other address.
            let name = String::from_utf8(name).ok();
            match name.as_deref().and_then(address_literal) {
                Some(ip) => ip.to_string(),
                None => match name {
                    Some(name) if plain_hostname(&name) => name,
                    _ => {
                        s.write_all(&socks_reply(SOCKS_BAD_ADDRESS)).await?;
                        return Ok(None);
                    }
                },
            }
        }
        _ => {
            s.write_all(&socks_reply(SOCKS_BAD_ADDRESS)).await?;
            return Ok(None);
        }
    };
    let mut port = [0u8; 2];
    s.read_exact(&mut port).await?;
    if req[0] != 5 || req[1] != 1 {
        s.write_all(&socks_reply(SOCKS_BAD_COMMAND)).await?;
        return Ok(None);
    }
    Ok(Some((host, u16::from_be_bytes(port))))
}

#[cfg(test)]
mod tests {
    use super::super::{set_confirmed_proxy, set_proxy, Reach};
    use super::*;
    use std::sync::Mutex;

    /// Ask the relay at `port` for `host:port`; the SOCKS5 reply code.
    async fn ask(relay: u16, host: &str, port: u16) -> (u8, TcpStream) {
        let mut s = TcpStream::connect(("127.0.0.1", relay)).await.unwrap();
        s.write_all(&[5, 1, 0]).await.unwrap();
        let mut pick = [0u8; 2];
        s.read_exact(&mut pick).await.unwrap();
        assert_eq!(pick, [5, 0]);
        let mut req = vec![5, 1, 0, 3, host.len() as u8];
        req.extend_from_slice(host.as_bytes());
        req.extend_from_slice(&port.to_be_bytes());
        s.write_all(&req).await.unwrap();
        let mut reply = [0u8; 10];
        s.read_exact(&mut reply).await.unwrap();
        (reply[1], s)
    }

    /// A server that answers every connection with `hello` and counts them.
    async fn greeter(hello: &'static [u8]) -> (u16, Arc<Mutex<usize>>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(0));
        let count = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                *count.lock().unwrap() += 1;
                let _ = s.write_all(hello).await;
            }
        });
        (port, seen)
    }

    /// A SOCKS5 proxy that records each CONNECT target and then speaks `hello`.
    async fn fake_upstream(hello: &'static [u8]) -> (String, Arc<Mutex<Vec<Vec<u8>>>>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut hello_in = [0u8; 3];
                if s.read_exact(&mut hello_in).await.is_err() {
                    continue;
                }
                let _ = s.write_all(&[5, 0]).await;
                let mut head = [0u8; 4];
                if s.read_exact(&mut head).await.is_err() {
                    continue;
                }
                let len = match head[3] {
                    1 => 4,
                    4 => 16,
                    _ => {
                        let mut n = [0u8; 1];
                        let _ = s.read_exact(&mut n).await;
                        n[0] as usize
                    }
                };
                let mut rest = vec![0u8; len + 2];
                let _ = s.read_exact(&mut rest).await;
                // Only CONNECT, not the probe that looks for Tor.
                if head[1] == 1 {
                    let mut target = vec![head[3]];
                    target.extend_from_slice(&rest[..len]);
                    log.lock().unwrap().push(target);
                }
                let _ = s.write_all(&socks_reply(0)).await;
                let _ = s.write_all(hello).await;
            }
        });
        (format!("socks5://127.0.0.1:{port}"), seen)
    }

    async fn read_all(mut s: TcpStream) -> Vec<u8> {
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out).await;
        out
    }

    #[tokio::test]
    async fn the_relay_refuses_this_mac_and_the_local_network() {
        let (port, seen) = greeter(b"secret").await;
        let relay = Relay::start(|_| true, None).await.unwrap();
        for host in ["127.0.0.1", "localhost", "192.168.1.1", "printer.local"] {
            let (code, _) = ask(relay.port(), host, port).await;
            assert_eq!(code, SOCKS_NOT_ALLOWED, "{host}");
        }
        assert_eq!(*seen.lock().unwrap(), 0);
    }

    /// An app port opens that port of this Mac by its loopback names, and
    /// nothing else that is not public.
    #[tokio::test]
    async fn the_relay_opens_one_port_of_this_mac() {
        let (app, _) = greeter(b"app").await;
        let (other, seen) = greeter(b"secret").await;
        let relay = Relay::start(|_| true, Some(app)).await.unwrap();
        for host in ["127.0.0.1", "localhost"] {
            let (code, s) = ask(relay.port(), host, app).await;
            assert_eq!(code, SOCKS_OK, "{host}");
            assert_eq!(read_all(s).await, b"app");
            let (code, _) = ask(relay.port(), host, other).await;
            assert_eq!(code, SOCKS_NOT_ALLOWED, "{host}");
        }
        for host in ["192.168.1.1", "printer.local", "x.localhost", "127.0.0.2"] {
            let (code, _) = ask(relay.port(), host, app).await;
            assert_eq!(code, SOCKS_NOT_ALLOWED, "{host}");
        }
        assert_eq!(*seen.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn the_relay_refuses_ports_outside_the_policy() {
        let relay = Relay::start(|p| p == 443, None).await.unwrap();
        let (code, _) = ask(relay.port(), "example.com", 22).await;
        assert_eq!(code, SOCKS_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn the_relay_carries_allowed_connections() {
        let (port, _) = greeter(b"hello").await;
        let relay = Relay::serve(Arc::new(move |_, _| {
            Box::pin(
                async move { connect_first(&[SocketAddr::from(([127, 0, 0, 1], port))]).await },
            )
        }))
        .await
        .unwrap();
        let (code, s) = ask(relay.port(), "site.example", 443).await;
        assert_eq!(code, SOCKS_OK);
        assert_eq!(read_all(s).await, b"hello");
    }

    #[tokio::test]
    async fn address_literals_sent_as_names_get_the_address_rules() {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let relay = Relay::serve(Arc::new(move |host, _| {
            log.lock().unwrap().push(host);
            Box::pin(async { Err::<TcpStream, String>("recorded".into()) })
        }))
        .await
        .unwrap();
        for name in ["2606:4700::1111", "[2606:4700::1111]", "93.184.216.34"] {
            assert_eq!(ask(relay.port(), name, 443).await.0, SOCKS_NOT_ALLOWED);
        }
        let want = ["2606:4700::1111", "2606:4700::1111", "93.184.216.34"];
        assert_eq!(*asked.lock().unwrap(), want);

        // This Mac and the local network stay out of reach.
        let relay = Relay::start(|_| true, None).await.unwrap();
        for name in ["::1", "[::1]", "::ffff:127.0.0.1", "fe80::1", "fd00::5"] {
            let (code, _) = ask(relay.port(), name, 443).await;
            assert_eq!(code, SOCKS_NOT_ALLOWED, "{name}");
        }
        assert_eq!(ask(relay.port(), "a b", 443).await.0, SOCKS_BAD_ADDRESS);
    }

    #[tokio::test]
    async fn a_public_ipv6_site_is_reached_through_the_proxy() {
        let (proxy, seen) = fake_upstream(b"v6").await;
        set_proxy(Some(proxy));
        let relay = Relay::start(|_| true, None).await.unwrap();
        let (code, s) = ask(relay.port(), "2606:4700::1111", 443).await;
        assert_eq!(code, SOCKS_OK);
        assert_eq!(read_all(s).await, b"v6");
        let ip: Ipv6Addr = "2606:4700::1111".parse().unwrap();
        let mut want = vec![4];
        want.extend_from_slice(&ip.octets());
        assert_eq!(seen.lock().unwrap()[0], want);
    }

    #[tokio::test]
    async fn dropping_the_relay_closes_its_tunnels() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        // Accepts and then stays silent, so the tunnel stays open.
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((s, _)) = l.accept().await {
                held.push(s);
            }
        });
        let relay = Relay::serve(Arc::new(move |_, _| {
            Box::pin(
                async move { connect_first(&[SocketAddr::from(([127, 0, 0, 1], port))]).await },
            )
        }))
        .await
        .unwrap();
        let (code, s) = ask(relay.port(), "site.example", 443).await;
        assert_eq!(code, SOCKS_OK);
        drop(relay);
        let closed = tokio::time::timeout(Duration::from_secs(5), read_all(s)).await;
        assert!(closed.is_ok(), "the tunnel outlived its relay");
    }

    #[tokio::test]
    async fn a_proxy_that_does_not_resolve_names_gets_the_checked_address() {
        let (proxy, seen) = fake_upstream(b"via proxy").await;
        set_proxy(Some(proxy));
        let route = super::super::route_with("example.com", 443, Reach::Public, |_, _| async {
            Ok(vec![SocketAddr::from(([93, 184, 216, 34], 443))])
        })
        .await
        .unwrap();
        let s = connect_route("example.com", 443, &route).await.unwrap();
        assert_eq!(read_all(s).await, b"via proxy");
        assert_eq!(seen.lock().unwrap()[0], vec![1, 93, 184, 216, 34]);
    }

    #[tokio::test]
    async fn a_proxy_that_resolves_names_gets_the_name() {
        let (proxy, seen) = fake_upstream(b"named").await;
        let proxy = proxy.replace("socks5://", "socks5h://");
        set_proxy(Some(proxy.clone()));
        set_confirmed_proxy(Some(proxy));
        let route = route_public("example.com", 443).await.unwrap();
        let s = connect_route("example.com", 443, &route).await.unwrap();
        assert_eq!(read_all(s).await, b"named");
        let mut want = vec![3];
        want.extend_from_slice(b"example.com");
        assert_eq!(seen.lock().unwrap()[0], want);
    }

    #[tokio::test]
    async fn an_unconfirmed_proxy_that_resolves_names_is_not_used_for_public_sites() {
        let (proxy, seen) = fake_upstream(b"").await;
        set_proxy(Some(proxy.replace("socks5://", "socks5h://")));
        assert!(route_public("example.com", 443).await.is_err());
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn loopback_is_reached_directly_while_a_proxy_is_set() {
        set_proxy(Some("socks5h://127.0.0.1:1".into()));
        let (port, _) = greeter(b"local").await;
        let s = connect_tcp("127.0.0.1", port, Reach::Lan).await.unwrap();
        assert_eq!(read_all(s).await, b"local");
    }

    #[tokio::test]
    async fn http_proxies_get_a_connect_request_with_their_password() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let got = Arc::new(Mutex::new(String::new()));
        let log = got.clone();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 1024];
            let n = s.read(&mut buf).await.unwrap();
            *log.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
            let _ = s
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\ntunnel")
                .await;
        });
        let proxy = format!("http://us%40r:p%3Ass@127.0.0.1:{port}");
        let s = via_proxy(&proxy, &Target::Name("example.com", 443))
            .await
            .unwrap();
        assert_eq!(read_all(s).await, b"tunnel");
        let req = got.lock().unwrap().clone();
        assert!(
            req.starts_with("CONNECT example.com:443 HTTP/1.1\r\n"),
            "{req}"
        );
        let token = base64::engine::general_purpose::STANDARD.encode("us@r:p:ss");
        assert!(
            req.contains(&format!("Proxy-Authorization: Basic {token}")),
            "{req}"
        );
    }

    #[tokio::test]
    async fn a_dead_proxy_fails_and_never_connects_directly() {
        let (port, seen) = greeter(b"direct").await;
        set_proxy(Some("socks5://127.0.0.1:1".into()));
        let route = super::super::route_with("example.com", port, Reach::Public, |_, _| async {
            Ok(vec![SocketAddr::from(([93, 184, 216, 34], 443))])
        })
        .await
        .unwrap();
        let err = connect_route("example.com", port, &route)
            .await
            .unwrap_err();
        assert!(err.contains("not answering"), "{err}");
        assert_eq!(*seen.lock().unwrap(), 0);
    }

    #[test]
    fn https_proxies_cannot_carry_raw_connections() {
        set_proxy(Some("https://proxy.example:443".into()));
        assert!(check_tunnel_proxy().unwrap_err().contains("Privacy panel"));
        for ok in [
            None,
            Some("socks5h://127.0.0.1:9050"),
            Some("http://10.0.0.1:3128"),
        ] {
            set_proxy(ok.map(str::to_string));
            assert!(check_tunnel_proxy().is_ok(), "{ok:?}");
        }
    }

    #[test]
    fn host_names_that_could_bend_a_request_are_refused() {
        for bad in ["", "a b", "a\r\nX: y", "a:b", "a/b", &"x".repeat(254)] {
            assert!(!plain_hostname(bad), "{bad:?}");
        }
        assert!(plain_hostname("api-1.example_x.com"));
        assert_eq!(percent_decode("a%40b%zz%4"), b"a@b%zz%4");
    }
}
