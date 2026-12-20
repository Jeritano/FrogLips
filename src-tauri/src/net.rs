//! Outbound network access: the HTTP client factory, the optional proxy, and
//! the checks on where a request may go.
//!
//! Clients that leave this Mac are built here ([`client_builder`],
//! [`SharedClient`], [`pinned_client`]), raw connections come from
//! [`connect_tcp`], and programs that cannot check their own connections go
//! through a [`Relay`]. One `web_proxy` setting then routes web tools, the
//! browser tool, cloud model APIs and custom backends, model catalogs and the
//! updater through a proxy, typically Tor's SOCKS port
//! (`socks5h://127.0.0.1:9050`). Clients for this Mac only come from
//! [`loopback_client_builder`]. A test at the bottom of this file fails if
//! code elsewhere opens connections of its own, except the files it lists.
//!
//! Not covered yet: [`NOT_PROXIED`] names what still connects directly. The
//! Privacy panel shows that list. Child programs get the proxy through
//! [`proxy_env`] when they start, and keep what they started with.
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
//! When the proxy setting is unknown, because the settings file could not be
//! read, [`hold_outbound`] stops everything but loopback until the user saves
//! a choice in the Privacy panel.
//!
//! Clients read the proxy when they are built. Cached ones are tied to the
//! proxy they were built with ([`SharedClient`], [`pinned_client`]), so a
//! changed setting applies to the next request.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;

mod addr;
mod confine;
mod read;
mod relay;
#[cfg(test)]
pub mod test_support;

pub use addr::*;
pub use confine::*;
pub use read::*;
#[cfg_attr(not(feature = "browser-automation"), allow(unused_imports))]
pub use relay::*;

/// Outbound paths that do not use the proxy yet, in the words the Privacy
/// panel shows. An entry goes when its feature moves onto this module.
pub const NOT_PROXIED: &[&str] = &[
    "remote MCP servers and their sign-in",
    "MCP servers that run as programs on this Mac",
    "chat connectors (Telegram, Discord, Slack, Matrix, Mattermost, email)",
    "model downloads by the built-in engine",
];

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
    /// Why nothing but loopback may connect until the user chooses a proxy.
    held: Option<String>,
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

/// Stop every connection that leaves this Mac until [`resume_outbound`]: used
/// when the proxy setting could not be read. Loopback keeps working.
pub fn hold_outbound(reason: &str) {
    with_proxy_state(|p| p.held = Some(reason.to_string()));
}

/// End a [`hold_outbound`], after the user saved their proxy choice.
pub fn resume_outbound() {
    with_proxy_state(|p| p.held = None);
}

/// Why outbound connections are stopped, if they are.
pub fn outbound_hold() -> Option<String> {
    with_proxy_state(|p| p.held.clone())
}

/// Why outbound connections wait after the settings file could not be read.
pub const LOST_PROXY_CHOICE: &str = "Froglips could not read its settings file at startup, so \
    it does not know whether you use a proxy. Nothing leaves this Mac until you save your proxy \
    choice in the Privacy panel";

/// Whether the proxy choice may have been lost at startup. `file` is the
/// settings file as read before loading (`None` when there is none), `loaded`
/// the proxy the loaded settings carry. Lost when the file could not be read
/// as settings and does not plainly show the same proxy, or none.
pub fn proxy_choice_lost(file: Option<std::io::Result<String>>, loaded: Option<&str>) -> bool {
    let text = match file {
        None => return false,
        Some(Err(_)) => return loaded.is_none(),
        Some(Ok(text)) => text,
    };
    if serde_json::from_str::<crate::settings::Settings>(&text).is_ok() {
        return false;
    }
    let raw = serde_json::from_str::<serde_json::Value>(&text).ok();
    match raw.as_ref().map(|v| v.get("web_proxy")) {
        Some(None | Some(serde_json::Value::Null)) => false,
        Some(Some(serde_json::Value::String(url))) => {
            let url = url.trim();
            !url.is_empty() && loaded != Some(url)
        }
        _ => loaded.is_none(),
    }
}

/// The proxy every outbound connection must use, if any. While outbound is
/// held this is a proxy nothing listens on, so everything but loopback fails.
pub fn proxy_url() -> Option<String> {
    with_proxy_state(|p| match p.held {
        Some(_) => Some(DEAD_PROXY.to_string()),
        None => p.url.clone(),
    })
}

/// The proxy URL saved in settings, whether or not outbound is held.
fn configured_proxy() -> Option<String> {
    with_proxy_state(|p| p.url.clone())
}

/// True when outbound connections must go through a proxy.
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
    let bare = bare_host(host);
    if let Some(reason) = outbound_hold().filter(|_| !is_loopback_host(&bare)) {
        return Err(RouteError::Blocked(reason));
    }
    let proxy = proxy_url();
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

/// [`route_to`] for destinations the agent picked: public addresses only, and
/// a proxy that looks names up must be one that stays off the local network.
pub async fn route_public(host: &str, port: u16) -> Result<Route, RouteError> {
    let route = route_to(host, port, Reach::Public).await?;
    if route.addrs.is_empty() {
        ensure_proxy_confined().await.map_err(RouteError::Blocked)?;
    }
    Ok(route)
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
    let client = pinned_client_builder(host, route)
        .timeout(timeout)
        .build()?;
    cache.insert(key, (Instant::now(), client.clone()));
    Ok(client)
}

/// Builder for a client that follows no redirects and connects `host` only the
/// way `route` allows, for callers that set their own timeouts. Not cached.
pub fn pinned_client_builder(host: &str, route: &Route) -> reqwest::ClientBuilder {
    let b = client_builder_via(route.proxy.as_deref()).redirect(reqwest::redirect::Policy::none());
    if route.addrs.is_empty() {
        b
    } else {
        b.resolve_to_addrs(host, &route.addrs)
    }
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
                assert!(route.addrs.is_empty(), "{url} {host}");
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
            assert_eq!(ok.await.unwrap().addrs.len(), 1);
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
        assert_eq!(ok.await.unwrap().addrs.len(), 1);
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
    async fn a_hold_stops_everything_but_loopback_until_resumed() {
        use test_support::{response, FakeServer};
        let local = FakeServer::start(|_| response("200 OK", b"local")).await;
        hold_outbound("the settings file could not be read");
        assert!(proxy_enabled());
        let blocked = route_with("example.com", 443, Reach::Public, no_lookup).await;
        assert_eq!(
            blocked,
            Err(RouteError::Blocked(
                "the settings file could not be read".into()
            ))
        );
        assert!(proxy_env()
            .iter()
            .any(|(k, v)| *k == "ALL_PROXY" && v == DEAD_PROXY));
        let client = client_builder().build().unwrap();
        assert!(client.get("http://example.invalid/").send().await.is_err());
        let url = format!("http://127.0.0.1:{}/", local.port);
        assert!(client.get(url).send().await.is_ok());
        // Saving settings does not end it; only the user's choice does.
        set_proxy(None);
        assert!(proxy_enabled());
        resume_outbound();
        assert!(!proxy_enabled());
        let ok = route_with("example.com", 443, Reach::Public, |_, _| async {
            found("93.184.216.34")
        });
        assert!(ok.await.is_ok());
    }

    #[test]
    fn a_proxy_choice_is_lost_only_when_the_settings_cannot_show_it() {
        let file = |t: &str| Some(Ok(t.to_string()));
        let tor = Some("socks5h://127.0.0.1:9050");
        // Readable settings, or none at all: nothing lost.
        assert!(!proxy_choice_lost(None, None));
        assert!(!proxy_choice_lost(file("{}"), None));
        // A wrong type elsewhere: the proxy can still be read from the file.
        let typed = r#"{"setup_complete":"yes","web_proxy":"socks5h://127.0.0.1:9050"}"#;
        assert!(proxy_choice_lost(file(typed), None));
        assert!(!proxy_choice_lost(file(typed), tor));
        assert!(!proxy_choice_lost(
            file(r#"{"setup_complete":"yes"}"#),
            None
        ));
        // Cut short or unreadable: unknown unless the loaded settings name one.
        let cut = r#"{"theme":"dark","messaging":{"#;
        assert!(proxy_choice_lost(file(cut), None));
        assert!(!proxy_choice_lost(file(cut), tor));
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(proxy_choice_lost(Some(Err(denied)), None));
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
    /// Code outside this module that may still open connections of its own:
    /// (file or folder, the call allowed there or "" for any, why). An entry
    /// for any call is a path the Privacy panel lists as not covered.
    const OWN_CONNECTIONS: &[(&str, &str, &str)] = &[
        (
            "src/backend_process.rs",
            "TcpStream::connect(&addr)",
            "probes of the local Ollama and MLX servers",
        ),
        (
            "src/backend_process.rs",
            "TcpStream::connect((MLX_HOST, port))",
            "probe of the local MLX server",
        ),
        ("src/mcp/mod.rs", "", NOT_PROXIED[0]),
        ("src/messaging/", "", NOT_PROXIED[2]),
    ];

    /// The lines of `text` that are not inside a `#[cfg(test)] mod … { … }`
    /// block, with their line numbers. Relies on rustfmt layout.
    fn non_test_lines(text: &str) -> Vec<(usize, &str)> {
        let lines: Vec<&str> = text.lines().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < lines.len() {
            let opens_test_block = lines[i].trim() == "#[cfg(test)]"
                && lines.get(i + 1).is_some_and(|l| {
                    let l = l.trim_start();
                    (l.starts_with("mod ") || l.starts_with("pub mod ")) && l.ends_with('{')
                });
            if opens_test_block {
                let indent = &lines[i][..lines[i].len() - lines[i].trim_start().len()];
                let close = format!("{indent}}}");
                i += 2;
                while i < lines.len() && lines[i] != close {
                    i += 1;
                }
            } else {
                out.push((i + 1, lines[i]));
            }
            i += 1;
        }
        out
    }

    /// Files declared with `#[cfg(test)] mod name;`, as paths under `src/`.
    fn test_only_files(rel: &str, text: &str) -> Vec<String> {
        let dir = match rel.rsplit_once('/') {
            Some((d, f)) if f == "mod.rs" || f == "lib.rs" || f == "main.rs" => d.to_string(),
            Some((d, f)) => format!("{d}/{}", f.trim_end_matches(".rs")),
            None => String::new(),
        };
        let lines: Vec<&str> = text.lines().collect();
        let mut out = Vec::new();
        for pair in lines.windows(2) {
            let decl = pair[1].trim();
            if pair[0].trim() == "#[cfg(test)]" && decl.starts_with("mod ") && decl.ends_with(';') {
                let name = decl.trim_start_matches("mod ").trim_end_matches(';');
                out.push(format!("{dir}/{name}.rs"));
                out.push(format!("{dir}/{name}/mod.rs"));
            }
        }
        out
    }

    fn direct_connection_pattern() -> regex::Regex {
        regex::Regex::new(concat!(
            r"\b(Client::(builder|new|default)|ClientBuilder::new|",
            r"reqwest(013)?::(blocking::)?get|connect_async\w*|TcpStream::connect\w*|",
            r"TcpSocket|UdpSocket::bind|lookup_host|to_socket_addrs|(Async)?SmtpTransport|",
            r"async_imap::connect|ureq::|isahc::|attohttpc::)",
        ))
        .unwrap()
    }

    #[test]
    fn the_connection_check_sees_the_usual_ways_to_connect() {
        let direct = direct_connection_pattern();
        for line in [
            "let c = reqwest::Client::builder().build();",
            "let c = reqwest::Client::default();",
            "std::net::TcpStream::connect_timeout(&a, t)",
            "tokio_tungstenite::connect_async_tls_with_config(url, None, false, None)",
            "let s = tokio::net::TcpSocket::new_v4()?;",
            "AsyncSmtpTransport::<Tokio1Executor>::relay(&host)",
            "let r = ureq::get(url).call();",
        ] {
            assert!(direct.is_match(line), "{line}");
        }
        let text = "fn a() {}\n#[cfg(test)]\nmod tests {\n    fn t() { x }\n}\nfn b() { y }\n";
        let kept: Vec<&str> = non_test_lines(text).into_iter().map(|(_, l)| l).collect();
        assert_eq!(kept, ["fn a() {}", "fn b() { y }"]);
        assert_eq!(
            test_only_files("src/lib.rs", "#[cfg(test)]\nmod window_tests;\n")[0],
            "src/window_tests.rs"
        );
    }

    #[test]
    fn every_outbound_connection_goes_through_this_module() {
        let direct = direct_connection_pattern();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut files = Vec::new();
        let mut stack = vec![root.join("src")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let rel = path
                        .strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned();
                    files.push((rel, std::fs::read_to_string(&path).unwrap()));
                }
            }
        }
        let test_files: Vec<String> = files
            .iter()
            .flat_map(|(rel, text)| test_only_files(rel, text))
            .collect();
        let mut used = vec![false; OWN_CONNECTIONS.len()];
        let mut found = Vec::new();
        for (rel, text) in &files {
            let own = rel == "src/net.rs" || rel.starts_with("src/net/");
            if own || test_files.contains(rel) {
                continue;
            }
            for (n, line) in non_test_lines(text) {
                if !direct.is_match(line) || line.trim_start().starts_with("//") {
                    continue;
                }
                let allowed = OWN_CONNECTIONS
                    .iter()
                    .position(|(p, call, _)| rel.starts_with(p) && line.contains(call));
                match allowed {
                    Some(i) => used[i] = true,
                    None => found.push(format!("{rel}:{n}: {}", line.trim())),
                }
            }
        }
        assert!(
            found.is_empty(),
            "use crate::net instead:\n{}",
            found.join("\n")
        );
        for ((path, call, why), used) in OWN_CONNECTIONS.iter().zip(used) {
            assert!(
                used,
                "{path} no longer needs the exemption for {call:?}; remove it, and its line \
                 in NOT_PROXIED, the Privacy panel docs and SECURITY.md if it has one"
            );
            if call.is_empty() {
                assert!(NOT_PROXIED.contains(why), "{path}: list it in NOT_PROXIED");
            }
        }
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
