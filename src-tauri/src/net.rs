//! Outbound network access: the HTTP client factory, the optional proxy, and
//! the checks on where a request may go.
//!
//! Every client that leaves this Mac is built through [`client_builder`], so
//! one `web_proxy` setting routes web tools, cloud model APIs, model catalogs
//! and the updater through a proxy, typically Tor's SOCKS port
//! (`socks5h://127.0.0.1:9050`). Clients for this Mac only come from
//! [`loopback_client_builder`]. A test at the bottom of this file fails if a
//! client is built anywhere else.
//!
//! What a proxy does and does not give: it hides the IP address. Cloud APIs
//! still see the account and the content, and timing or browser fingerprints
//! can still identify someone. Local models remain the real privacy win.
//!
//! Rules that hold while a proxy is set:
//!   * **No direct fallback.** If the proxy cannot be used, requests fail.
//!   * **No local name lookups** with `socks5h`, `http` and `https` proxies: the
//!     proxy resolves names. Plain `socks5` resolves names on this Mac.
//!   * **Loopback stays direct**, so Ollama, MLX and llama.cpp keep working.
//!
//! Clients read the proxy when they are built. Cached ones are tied to the
//! proxy they were built with ([`SharedClient`], [`pinned_client`]), so a
//! changed setting applies to the next request. Child processes get it from
//! [`proxy_env`].

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;

mod addr;
mod confine;
mod read;
#[cfg(test)]
pub mod test_support;

pub use addr::*;
pub use confine::*;
pub use read::*;

/// Generic, non-identifying User-Agent. Replaces the old "Froglips/0.x" strings
/// on the egress paths so a request doesn't advertise the app (a fingerprint).
pub const GENERIC_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// The proxy settings every client is built from.
#[derive(Clone, Default)]
struct ProxyState {
    /// Proxy URL, or `None` when direct.
    url: Option<String>,
    /// The proxy URL the user confirmed cannot reach their local network.
    confirmed: Option<String>,
}

#[cfg(not(test))]
static PROXY: Lazy<std::sync::RwLock<ProxyState>> = Lazy::new(Default::default);

#[cfg(not(test))]
fn with_proxy_state<T>(f: impl FnOnce(&mut ProxyState) -> T) -> T {
    f(&mut PROXY.write().unwrap_or_else(|e| e.into_inner()))
}

// Tests run in parallel threads, so each gets its own proxy setting.
#[cfg(test)]
thread_local! {
    static PROXY: std::cell::RefCell<ProxyState> = std::cell::RefCell::default();
}

#[cfg(test)]
fn with_proxy_state<T>(f: impl FnOnce(&mut ProxyState) -> T) -> T {
    PROXY.with(|p| f(&mut p.borrow_mut()))
}

/// Loopback hosts that must never be proxied — the local inference backends.
const NO_PROXY_HOSTS: &str = "localhost,127.0.0.1,::1,0.0.0.0";

/// Validate a proxy URL before storing it. Accepts socks5h/socks5/http/https
/// with a host and a port. `socks5h` is recommended (remote DNS).
pub fn validate_proxy_url(url: &str) -> Result<(), String> {
    let u = url.trim();
    if u.is_empty() {
        return Ok(()); // empty == disabled
    }
    let scheme_ok = ["socks5h://", "socks5://", "http://", "https://"]
        .iter()
        .any(|s| u.starts_with(s));
    if !scheme_ok {
        return Err(
            "proxy must start with socks5h:// (recommended), socks5://, http://, or https://"
                .to_string(),
        );
    }
    let parsed = url::Url::parse(u).map_err(|e| format!("invalid proxy URL: {e}"))?;
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err("proxy URL is missing a host".to_string());
    }
    if parsed.port_or_known_default().is_none() {
        return Err("proxy URL is missing a port (e.g. socks5h://127.0.0.1:9050)".to_string());
    }
    Ok(())
}

/// Set (or clear) the active proxy. Called at startup from the persisted setting
/// and whenever settings are saved. Empty/whitespace clears it.
pub fn set_proxy(url: Option<String>) {
    let url = url.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    with_proxy_state(|p| p.url = url);
}

/// Record which proxy URL the user confirmed cannot reach their local network.
/// It only counts while it equals the active proxy.
pub fn set_confirmed_proxy(url: Option<String>) {
    let url = url.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    with_proxy_state(|p| p.confirmed = url);
}

/// The active proxy URL, if any.
pub fn proxy_url() -> Option<String> {
    with_proxy_state(|p| p.url.clone())
}

/// True when a proxy is configured.
pub fn proxy_enabled() -> bool {
    proxy_url().is_some()
}

/// True when the active proxy looks names up itself, so none may be looked up here.
pub fn proxy_resolves_names() -> bool {
    proxy_url().as_deref().is_some_and(resolves_names)
}

fn resolves_names(proxy: &str) -> bool {
    !matches!(url::Url::parse(proxy), Ok(p) if p.scheme() == "socks5")
}

/// The proxy as `scheme://host:port`, without credentials, for messages.
fn proxy_label(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) => format!(
            "{}://{}:{}",
            u.scheme(),
            u.host_str().unwrap_or("?"),
            u.port_or_known_default().unwrap_or(0)
        ),
        Err(_) => "(invalid proxy URL)".to_string(),
    }
}

/// The `reqwest::Proxy` for `url`, with loopback bypass. A URL that cannot be
/// used becomes a proxy nothing listens on, so requests fail instead of
/// connecting directly. Loopback destinations keep working either way.
fn proxy_for(url: &str) -> reqwest::Proxy {
    reqwest::Proxy::all(url)
        .or_else(|_| reqwest::Proxy::all(DEAD_PROXY))
        .expect("the fallback proxy URL is valid")
        .no_proxy(reqwest::NoProxy::from_string(NO_PROXY_HOSTS))
}

/// Nothing listens here.
const DEAD_PROXY: &str = "socks5h://127.0.0.1:1";

/// Async client builder with the proxy (if set) and a generic User-Agent.
/// Callers add their own timeouts and headers. Only an unset proxy gives a
/// direct client.
pub fn client_builder() -> reqwest::ClientBuilder {
    client_builder_via(proxy_url().as_deref())
}

fn client_builder_via(proxy: Option<&str>) -> reqwest::ClientBuilder {
    let b = reqwest::Client::builder().user_agent(GENERIC_UA);
    match proxy {
        Some(url) => b.proxy(proxy_for(url)),
        None => b,
    }
}

/// Client for servers on this Mac only. Never uses a proxy, including one from
/// the environment, because these requests must not leave the machine.
pub fn loopback_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder().no_proxy()
}

/// Blocking variant of [`loopback_client_builder`].
pub fn loopback_blocking_client_builder() -> reqwest::blocking::ClientBuilder {
    reqwest::blocking::Client::builder().no_proxy()
}

/// A long-lived client that is rebuilt when the proxy setting changes.
pub struct SharedClient {
    configure: fn(reqwest::ClientBuilder) -> reqwest::ClientBuilder,
    slot: Mutex<Option<(Option<String>, reqwest::Client)>>,
}

impl SharedClient {
    pub const fn new(configure: fn(reqwest::ClientBuilder) -> reqwest::ClientBuilder) -> Self {
        Self {
            configure,
            slot: Mutex::new(None),
        }
    }

    pub fn get(&self) -> Result<reqwest::Client, reqwest::Error> {
        let proxy = proxy_url();
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((built_for, client)) = slot.as_ref() {
            if *built_for == proxy {
                return Ok(client.clone());
            }
        }
        let client = (self.configure)(client_builder_via(proxy.as_deref())).build()?;
        *slot = Some((proxy, client.clone()));
        Ok(client)
    }
}

/// Why a host cannot be reached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteError {
    /// The destination is off limits.
    Blocked(String),
    /// The name could not be looked up.
    Unresolved(String),
}

impl std::fmt::Display for RouteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RouteError::Blocked(m) | RouteError::Unresolved(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for RouteError {}

/// A checked way to reach one host, for [`pinned_client`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    /// The proxy that was active when the host was checked.
    proxy: Option<String>,
    /// The only addresses the client may connect to. Empty means the proxy
    /// resolves the name, and nothing was looked up here.
    addrs: Vec<SocketAddr>,
}

impl Route {
    pub fn addrs(&self) -> &[SocketAddr] {
        &self.addrs
    }

    #[cfg_attr(not(feature = "browser-automation"), allow(dead_code))]
    pub fn proxy(&self) -> Option<&str> {
        self.proxy.as_deref()
    }
}

/// Check that `host` is within `reach` and decide how to connect to it.
pub async fn route_to(host: &str, port: u16, reach: Reach) -> Result<Route, RouteError> {
    route_with(host, port, reach, |h, p| async move {
        tokio::net::lookup_host((h.as_str(), p))
            .await
            .map(|a| a.collect())
    })
    .await
}

async fn route_with<F, Fut>(
    host: &str,
    port: u16,
    reach: Reach,
    lookup: F,
) -> Result<Route, RouteError>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: std::future::Future<Output = std::io::Result<Vec<SocketAddr>>>,
{
    if !host_allowed(host, reach) {
        return Err(RouteError::Blocked(format!(
            "host '{host}' is a private, loopback or reserved address"
        )));
    }
    let proxy = proxy_url();
    let bare = bare_host(host);
    if let Ok(ip) = bare.parse::<IpAddr>() {
        let addrs = vec![SocketAddr::new(ip, port)];
        return Ok(Route { proxy, addrs });
    }
    let loopback = is_loopback_host(&bare);
    if proxy.as_deref().is_some_and(resolves_names) && !loopback {
        let addrs = Vec::new();
        return Ok(Route { proxy, addrs });
    }
    if bare.ends_with(".onion") {
        return Err(RouteError::Unresolved(
            "onion sites need a Tor proxy (socks5h://) in the Privacy panel".to_string(),
        ));
    }
    let addrs = lookup(bare, port)
        .await
        .map_err(|e| RouteError::Unresolved(format!("host '{host}' does not resolve: {e}")))?;
    if addrs.is_empty() {
        return Err(RouteError::Unresolved(format!(
            "host '{host}' yielded no addresses"
        )));
    }
    for a in &addrs {
        if !ip_allowed(&a.ip(), reach) || (loopback && !is_loopback_host(&a.ip().to_string())) {
            return Err(RouteError::Blocked(format!(
                "host '{host}' resolves to a private, loopback or reserved address ({})",
                a.ip()
            )));
        }
    }
    Ok(Route { proxy, addrs })
}

type PinnedClients = HashMap<String, (Instant, reqwest::Client)>;
static PINNED: Lazy<Mutex<PinnedClients>> = Lazy::new(Default::default);
/// How long a pinned client and its connection pool are reused.
const PINNED_TTL: Duration = Duration::from_secs(60);

/// A client that follows no redirects and connects `host` only the way `route`
/// allows. Clients are reused for a minute, keyed by everything that decides
/// where they connect, so a reused one can only go where this call checked.
pub fn pinned_client(
    host: &str,
    route: &Route,
    timeout: Duration,
) -> Result<reqwest::Client, reqwest::Error> {
    let mut addrs = route.addrs.clone();
    addrs.sort();
    let key = format!("{host}|{}|{:?}|{addrs:?}", timeout.as_millis(), route.proxy);
    let mut cache = PINNED.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|_, (built, _)| built.elapsed() < PINNED_TTL);
    if let Some((_, client)) = cache.get(&key) {
        return Ok(client.clone());
    }
    let mut b = client_builder_via(route.proxy.as_deref())
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none());
    if !route.addrs.is_empty() {
        b = b.resolve_to_addrs(host, &route.addrs);
    }
    let client = b.build()?;
    cache.insert(key, (Instant::now(), client.clone()));
    Ok(client)
}

/// Same scheme, host and port.
pub fn same_origin(a: &url::Url, b: &url::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// True when a stored key may be sent to `url`: https, or a server on this Mac.
pub fn key_may_travel(url: &url::Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => url.host_str().is_some_and(is_loopback_host),
        _ => false,
    }
}

/// Follow up to three redirects, https only, to hosts that pass `allowed`.
pub fn redirects_within(allowed: fn(&str) -> bool) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        let ok = attempt.url().scheme() == "https" && attempt.url().host_str().is_some_and(allowed);
        if attempt.previous().len() > 3 {
            attempt.error("too many redirects")
        } else if ok {
            attempt.follow()
        } else {
            attempt.error("redirect to another site")
        }
    })
}

/// `(KEY, value)` pairs to inject into a child process's environment so external
/// CLIs (the `hf` downloader, the Ollama daemon) route through the same proxy.
/// Empty when no proxy is set. Covers the common lowercase + uppercase forms.
pub fn proxy_env() -> Vec<(&'static str, String)> {
    match proxy_url() {
        None => Vec::new(),
        Some(url) => vec![
            ("ALL_PROXY", url.clone()),
            ("HTTPS_PROXY", url.clone()),
            ("HTTP_PROXY", url.clone()),
            ("https_proxy", url.clone()),
            ("http_proxy", url.clone()),
            // Never send loopback through the proxy (local backends/daemon).
            ("NO_PROXY", NO_PROXY_HOSTS.to_string()),
            ("no_proxy", NO_PROXY_HOSTS.to_string()),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_proxy_urls() {
        assert!(validate_proxy_url("").is_ok()); // disabled
        assert!(validate_proxy_url("socks5h://127.0.0.1:9050").is_ok());
        assert!(validate_proxy_url("http://10.0.0.1:8080").is_ok());
        // missing scheme
        assert!(validate_proxy_url("127.0.0.1:9050").is_err());
        // missing port
        assert!(validate_proxy_url("socks5h://127.0.0.1").is_err());
        // bogus scheme
        assert!(validate_proxy_url("ftp://x:1").is_err());
    }

    #[test]
    fn set_get_and_env_roundtrip() {
        set_proxy(Some("socks5h://127.0.0.1:9050".to_string()));
        assert!(proxy_enabled());
        assert_eq!(proxy_url().as_deref(), Some("socks5h://127.0.0.1:9050"));
        let env = proxy_env();
        assert!(env
            .iter()
            .any(|(k, v)| *k == "ALL_PROXY" && v.contains("9050")));
        assert!(env.iter().any(|(k, _)| *k == "NO_PROXY"));
        // clearing with whitespace disables
        set_proxy(Some("   ".to_string()));
        assert!(!proxy_enabled());
        assert!(proxy_env().is_empty());
    }
    /// Looking anything up here would reveal the site to the local network.
    async fn no_lookup(_: String, _: u16) -> std::io::Result<Vec<SocketAddr>> {
        panic!("looked up a name on this Mac");
    }

    fn found(ip: &str) -> std::io::Result<Vec<SocketAddr>> {
        Ok(vec![SocketAddr::new(ip.parse().unwrap(), 443)])
    }

    #[tokio::test]
    async fn names_are_left_to_a_proxy_that_resolves_them() {
        for url in ["socks5h://127.0.0.1:9050", "http://127.0.0.1:3128"] {
            set_proxy(Some(url.into()));
            for host in ["example.com", "abcdef.onion"] {
                let route = route_with(host, 443, Reach::Public, no_lookup)
                    .await
                    .unwrap();
                assert!(route.addrs().is_empty(), "{url} {host}");
            }
            // Literals and local names are still refused before the proxy sees them.
            for host in ["192.168.1.1", "[::1]", "nas.local", "169.254.169.254"] {
                let r = route_with(host, 443, Reach::Public, no_lookup).await;
                assert!(matches!(r, Err(RouteError::Blocked(_))), "{url} {host}");
            }
        }
    }

    #[tokio::test]
    async fn names_resolved_here_are_checked_and_pinned() {
        for proxy in [None, Some("socks5://127.0.0.1:1080".to_string())] {
            set_proxy(proxy);
            let ok = route_with("example.com", 443, Reach::Public, |_, _| async {
                found("93.184.216.34")
            });
            assert_eq!(ok.await.unwrap().addrs().len(), 1);
            let bad = route_with("rebind.example.com", 443, Reach::Public, |_, _| async {
                found("10.0.0.1")
            });
            assert!(matches!(bad.await, Err(RouteError::Blocked(_))));
            // Never sent to the local resolver, which would reveal it.
            let onion = route_with("abcdef.onion", 443, Reach::Public, no_lookup).await;
            assert!(matches!(onion, Err(RouteError::Unresolved(_))));
        }
    }

    #[tokio::test]
    async fn localhost_is_direct_and_stays_local() {
        set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        let ok = route_with("localhost", 1234, Reach::Lan, |_, _| async {
            found("127.0.0.1")
        });
        assert_eq!(ok.await.unwrap().addrs().len(), 1);
        let bad = route_with("app.localhost", 1234, Reach::Lan, |_, _| async {
            found("192.168.1.9")
        });
        assert!(matches!(bad.await, Err(RouteError::Blocked(_))));
    }

    #[tokio::test]
    async fn a_pinned_client_connects_only_to_its_addresses() {
        use test_support::{response, FakeServer};
        let server = FakeServer::start(|_| response("200 OK", b"here")).await;
        let route = Route {
            proxy: None,
            addrs: vec![
                // The first address refuses; the client may try the second.
                SocketAddr::from(([127, 0, 0, 1], 1)),
                SocketAddr::from(([127, 0, 0, 1], server.port)),
            ],
        };
        // The name does not exist, so only the pin can make this work.
        let url = format!("http://pinned.invalid:{}/", server.port);
        let resp = pinned_client("pinned.invalid", &route, Duration::from_secs(5))
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.text().await.unwrap(), "here");
    }

    #[tokio::test]
    async fn clients_follow_the_proxy_setting_without_a_restart() {
        use test_support::{response, FakeServer};
        static CLIENT: SharedClient = SharedClient::new(|b| b.timeout(Duration::from_secs(5)));
        let get = || async {
            let client = CLIENT.get().unwrap();
            client.get("http://example.invalid/x").send().await
        };
        assert!(get().await.is_err());
        let proxy = FakeServer::as_proxy(|_| response("200 OK", b"")).await;
        assert!(get().await.is_ok());
        assert!(proxy.requests()[0].starts_with("GET http://example.invalid/x "));
    }

    #[tokio::test]
    async fn a_broken_proxy_never_means_a_direct_connection() {
        use test_support::{response, FakeServer};
        let site = FakeServer::start(|_| response("200 OK", b"")).await;
        let route = Route {
            proxy: Some("not a proxy url".into()),
            addrs: vec![SocketAddr::from(([127, 0, 0, 1], site.port))],
        };
        let client = pinned_client("site.invalid", &route, Duration::from_secs(5)).unwrap();
        let url = format!("http://site.invalid:{}/", site.port);
        assert!(client.get(url).send().await.is_err());
        assert!(site.requests().is_empty());
    }

    #[tokio::test]
    async fn local_servers_are_reached_past_the_proxy() {
        use test_support::{response, FakeServer};
        set_proxy(Some("socks5h://127.0.0.1:1".into()));
        let server = FakeServer::start(|_| response("200 OK", b"local")).await;
        for builder in [client_builder(), loopback_client_builder()] {
            let url = format!("http://127.0.0.1:{}/", server.port);
            assert!(builder.build().unwrap().get(url).send().await.is_ok());
        }
    }

    #[tokio::test]
    async fn readers_stop_at_their_limit() {
        use test_support::{response, FakeServer};
        let server = FakeServer::start(|_| response("200 OK", b"[1,2,3,4,5]")).await;
        let url = format!("http://127.0.0.1:{}/", server.port);
        let get = || async { reqwest::get(&url).await.unwrap() };
        assert_eq!(
            read_json_capped::<Vec<u8>>(get().await, 11).await.unwrap(),
            [1, 2, 3, 4, 5]
        );
        assert!(read_json_capped::<Vec<u8>>(get().await, 10).await.is_err());
        assert_eq!(read_text_capped(get().await, 4).await, "[1,2");
        let (body, _, cut) = read_prefix(get().await, 4).await.unwrap();
        assert_eq!((body.as_slice(), cut), (&b"[1,2"[..], true));
    }

    #[test]
    fn keys_travel_encrypted_or_locally() {
        let ok = |u: &str| key_may_travel(&url::Url::parse(u).unwrap());
        assert!(ok("https://api.example.com"));
        assert!(ok("http://127.0.0.1:8080"));
        assert!(ok("http://localhost:8080"));
        assert!(!ok("http://api.example.com"));
        assert!(!ok("http://192.168.1.5:8080"));
    }

    #[test]
    fn origins_compare_scheme_host_and_port() {
        let same = |a: &str, b: &str| {
            same_origin(&url::Url::parse(a).unwrap(), &url::Url::parse(b).unwrap())
        };
        assert!(same("https://a.example/x", "https://A.example:443/y"));
        assert!(!same("https://a.example", "https://a.example:8443"));
        assert!(!same("https://a.example", "http://a.example"));
        assert!(!same("https://a.example", "https://b.example"));
    }
    /// Files that may still open connections of their own, and why. Everything
    /// else goes through this module.
    const OWN_CONNECTIONS: &[(&str, &str)] = &[
        ("src/backend_process.rs", "probes of local model servers"),
        // Still to be moved onto this module.
        ("src/mcp/mod.rs", "remote MCP servers"),
        ("src/messaging/", "chat platform connectors"),
    ];

    #[test]
    fn every_outbound_connection_goes_through_this_module() {
        let direct = regex::Regex::new(
            r"\b(Client::(builder|new)|ClientBuilder::new|reqwest(013)?::(blocking::)?get|connect_async|TcpStream::connect|UdpSocket::bind|lookup_host|to_socket_addrs)\b",
        )
        .unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut stack = vec![root.join("src")];
        let mut found = Vec::new();
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                let exempt = rel == "src/net.rs"
                    || rel.starts_with("src/net/")
                    || OWN_CONNECTIONS.iter().any(|(p, _)| rel.starts_with(p));
                if exempt || path.extension().is_none_or(|e| e != "rs") {
                    continue;
                }
                let text = std::fs::read_to_string(&path).unwrap();
                // Test code may talk to its own test servers.
                let code = text.split("\n#[cfg(test)]\nmod tests").next().unwrap();
                for (n, line) in code.lines().enumerate() {
                    if direct.is_match(line) && !line.trim_start().starts_with("//") {
                        found.push(format!("{rel}:{}: {}", n + 1, line.trim()));
                    }
                }
            }
        }
        assert!(
            found.is_empty(),
            "use crate::net instead:\n{}",
            found.join("\n")
        );
    }

    #[test]
    fn the_webview_reaches_nothing_but_this_mac() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let conf: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("tauri.conf.json")).unwrap())
                .unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        for directive in csp.split(';') {
            let mut words = directive.split_whitespace();
            let Some(name) = words.next() else { continue };
            for source in words {
                let local = [
                    "'self'",
                    "'none'",
                    "'unsafe-inline'",
                    "data:",
                    "blob:",
                    "ipc:",
                ]
                .contains(&source)
                    || source.starts_with("http://127.0.0.1:")
                    || source.starts_with("http://localhost:")
                    || source == "http://ipc.localhost";
                assert!(local, "{name} allows {source}");
            }
        }
        let caps = std::fs::read_to_string(root.join("capabilities/default.json")).unwrap();
        assert!(
            !caps.contains("updater:"),
            "updates run through app commands"
        );
    }
}
