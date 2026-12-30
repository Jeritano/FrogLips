//! Outbound network access: the HTTP client factory, the optional proxy, and
//! the checks on where a request may go.
//!
//! Clients that leave this Mac are built here ([`client_builder`],
//! [`SharedClient`], [`pinned_client`]), raw connections are made the way a
//! checked [`Route`] allows ([`connect_route`]), and programs that cannot
//! check their own connections go through a [`Relay`]. One `web_proxy`
//! setting then routes web tools, the browser tool, cloud model APIs and
//! custom backends, model catalogs, the chat connectors and the updater
//! through a proxy, typically Tor's SOCKS port (`socks5h://127.0.0.1:9050`). Clients for this Mac only come from
//! [`loopback_client_builder`]. A test at the bottom of this file fails if
//! code elsewhere opens connections of its own, except the files it lists.
//!
//! Not covered yet: [`not_proxied_for`] names what still connects directly. The
//! Privacy panel shows that list. Programs the app starts (the Ollama service,
//! the Hugging Face downloader, llmpm installs) get the proxy through
//! [`proxy_env`] when they start, use it only if they support it, and keep what
//! they started with. The agent's shell and code children, and the programs an
//! AppleScript starts with `do shell script`, get it too, and their sandbox
//! refuses direct connections while a proxy is set (`agent/shell.rs`). The
//! apps an AppleScript drives are not in that sandbox. The MLX server and
//! llmpm serve always run offline.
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
//! read, [`hold_outbound`] stops everything that uses this module, except
//! loopback, until the user saves a choice in the Privacy panel, on this launch
//! and the next ones. A save never turns the proxy off unless the user
//! cleared it ([`proxy_for_save`]).
//!
//! Clients read the proxy when they are built. Cached ones are tied to the
//! proxy they were built with ([`SharedClient`], [`pinned_client`]), so a
//! changed setting applies to the next request.
//!
//! Clients built here use only the proxy set in the Privacy panel. A proxy in
//! macOS network settings or in the environment is not used, so a direct
//! client connects where its checks said and requests to this Mac never leave
//! it. While none is set here, programs the app starts and the Native engine's
//! own downloader follow their own proxy settings; [`system_proxy`] names the
//! macOS one for the Privacy panel.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;

mod addr;
mod confine;
mod hold;
mod read;
mod relay;
mod system_proxy;
#[cfg(test)]
pub mod test_support;

pub use addr::*;
pub use confine::*;
pub use hold::*;
pub use read::*;
#[cfg_attr(not(feature = "browser-automation"), allow(unused_imports))]
pub use relay::*;
pub use system_proxy::*;

/// Outbound paths that do not use the proxy yet, in the words the Privacy
/// panel shows. An entry goes when its feature moves onto this module.
pub const NOT_PROXIED: &[&str] = &[
    "model downloads through an Ollama service Froglips did not start, such as the Ollama \
     app (Ollama Cloud chats through it ask first, or are refused when nobody can answer)",
    "apps an AppleScript from the agent tells to open a page or connect, such as a browser \
     (every AppleScript call asks first)",
    "voice dictation on a Mac that cannot recognise speech by itself, which sends the audio \
     to Apple's speech service (it asks first while a proxy is set, does not start while \
     outbound is held, and stops when a proxy change or a hold no longer allows it)",
];

/// Shown with [`NOT_PROXIED`] while the proxy runs on another machine. Shell
/// and code children then reach this Mac and the proxy's port only, and the
/// sandbox can name a port but not a host.
pub const SHELL_VIA_REMOTE_PROXY: &str = "commands the agent runs in a shell or as code, to \
     servers on the proxy's port, while the proxy runs on another machine";

/// What the Privacy panel lists as not covered while `proxy` is the active
/// proxy.
pub fn not_proxied_for(proxy: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = NOT_PROXIED.iter().map(|s| s.to_string()).collect();
    if proxy.is_some_and(|p| !proxy_on_this_mac(p)) {
        out.push(SHELL_VIA_REMOTE_PROXY.to_string());
    }
    out
}

/// True when the proxy listens on this Mac. A URL that cannot be read counts
/// as on this Mac: requests through it fail, so nothing else may be reached.
pub fn proxy_on_this_mac(proxy: &str) -> bool {
    match url::Url::parse(proxy) {
        Ok(u) => u.host_str().is_none_or(is_loopback_host),
        Err(_) => true,
    }
}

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
    /// Why requests made here, except to loopback, wait for the proxy choice.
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

/// Called after the proxy or the hold changed, in the thread that changed it.
static ROUTE_WATCHERS: Mutex<Vec<fn()>> = Mutex::new(Vec::new());

/// Have `watch` called after every change to the proxy in effect or to the
/// outbound hold, for work that was admitted under the earlier setting.
pub fn on_route_change(watch: fn()) {
    ROUTE_WATCHERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(watch);
}

/// Change the proxy state; the watchers run after the change is in effect,
/// when the proxy or the hold differs from before.
fn update_route<T>(f: impl FnOnce(&mut ProxyState) -> T) -> T {
    let (out, changed) = with_proxy_state(|p| {
        let before = (p.url.clone(), p.held.clone());
        let out = f(p);
        (out, before != (p.url.clone(), p.held.clone()))
    });
    if changed {
        let watchers = ROUTE_WATCHERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for watch in watchers {
            watch();
        }
    }
    out
}

/// Hosts the child processes the app starts must not send through the proxy:
/// the local inference backends.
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
    if !client_takes(u) {
        return Err(
            "the proxy's host has a character that cannot be used in a proxy address: an \
             invisible one, a bracket or a letter outside a-z. Type the address again by hand; a \
             name with other letters has to be given in its xn-- form"
                .to_string(),
        );
    }
    Ok(())
}

/// Whether the HTTP clients send requests through the proxy `url`. They read
/// it as a URL and then, as the URL parser wrote it, once more by stricter
/// rules. When only the second reading fails they connect directly, without an
/// error, so such an address must never reach them.
fn client_takes(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| {
        String::from(u)
            .parse::<tauri::http::Uri>()
            .is_ok_and(|u| u.authority().is_some())
    })
}

fn non_empty(url: Option<String>) -> Option<String> {
    url.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Set (or clear) the active proxy: at startup from the saved setting, and when
/// the user saves a proxy choice. Empty/whitespace clears it.
pub fn set_proxy(url: Option<String>) {
    let url = non_empty(url);
    update_route(|p| p.url = url);
}

/// Record which proxy URL the user confirmed cannot reach their local network.
/// It only counts while it equals the active proxy.
pub fn set_confirmed_proxy(url: Option<String>) {
    let url = non_empty(url);
    with_proxy_state(|p| p.confirmed = url);
}

/// The proxy and confirmation a settings save writes, made active. Settings
/// that carry none keep the active ones, so settings read from a file that
/// failed to load cannot turn the proxy off. Clearing it is an explicit
/// [`set_proxy`] before the save.
pub fn proxy_for_save(
    url: Option<String>,
    confirmed: Option<String>,
) -> (Option<String>, Option<String>) {
    update_route(|p| {
        p.url = non_empty(url).or_else(|| p.url.clone());
        p.confirmed = non_empty(confirmed).or_else(|| p.confirmed.clone());
        (p.url.clone(), p.confirmed.clone())
    })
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

pub(crate) fn resolves_names(proxy: &str) -> bool {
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

/// The `reqwest::Proxy` for `url`. A request to a host [`is_loopback_host`]
/// accepts, the rule that also lets a key go over plain http, goes direct and
/// stays on this Mac; every other request goes to the proxy. A URL that cannot
/// be used becomes a proxy nothing listens on, so requests fail instead of
/// connecting directly.
fn proxy_for(url: &str) -> reqwest::Proxy {
    let target = if client_takes(url) && reqwest::Proxy::all(url).is_ok() {
        url.to_string()
    } else {
        DEAD_PROXY.to_string()
    };
    reqwest::Proxy::custom(move |dst| {
        (!dst.host_str().is_some_and(is_loopback_host)).then(|| target.clone())
    })
}

/// Nothing listens here.
const DEAD_PROXY: &str = "socks5h://127.0.0.1:1";

/// Async client builder with the proxy (if set) and a generic User-Agent.
/// Callers add their own timeouts and headers. Only an unset proxy gives a
/// direct client.
pub fn client_builder() -> reqwest::ClientBuilder {
    client_builder_via(proxy_url().as_deref())
}

/// Every client this module builds starts here. Without the app's proxy it is
/// really direct: the system proxy and proxy variables in the environment are
/// ignored, so pinned addresses are where it connects and local traffic stays
/// on this Mac.
fn client_builder_via(proxy: Option<&str>) -> reqwest::ClientBuilder {
    let b = reqwest::Client::builder().user_agent(GENERIC_UA);
    match proxy {
        Some(url) => b.proxy(proxy_for(url)),
        None => b.no_proxy(),
    }
}

/// Client for servers on this Mac only. Never uses a proxy, including one from
/// the environment, because these requests must not leave the machine, and
/// follows a redirect only to the server it asked ([`redirects_same_origin`]).
pub fn loopback_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(redirects_same_origin())
}

/// Blocking variant of [`loopback_client_builder`].
pub fn loopback_blocking_client_builder() -> reqwest::blocking::ClientBuilder {
    reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(redirects_same_origin())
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
    /// The only addresses a client on this route connects to (directly, or
    /// through the proxy); empty when the proxy resolves the name.
    pub fn addrs(&self) -> &[SocketAddr] {
        &self.addrs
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

/// [`route_to`] over addresses `host` already resolved to, so one lookup
/// decides both a policy and the connection. Each is checked as a fresh
/// lookup would be; a proxy that looks names up itself gets none of them.
pub async fn route_over(
    host: &str,
    port: u16,
    reach: Reach,
    addrs: Vec<SocketAddr>,
) -> Result<Route, RouteError> {
    route_with(host, port, reach, |_, _| async move { Ok(addrs) }).await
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

/// The way to a server on this Mac: straight to loopback, never through a
/// proxy. `None` unless `host` is exactly `localhost`, `127.0.0.1` or `::1`.
/// For addresses a person approved; the caller checks the port.
pub fn route_this_mac(host: &str, port: u16) -> Option<Route> {
    use std::net::{Ipv4Addr, Ipv6Addr};
    let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    let addrs = match host {
        // Development servers listen on either one.
        "localhost" => vec![v4, v6],
        "127.0.0.1" => vec![v4],
        "::1" | "[::1]" => vec![v6],
        _ => return None,
    };
    Some(Route { proxy: None, addrs })
}

/// True when a server answers at `host` (see [`route_this_mac`]) and `port`.
pub async fn answers_on_this_mac(host: &str, port: u16) -> bool {
    let Some(route) = route_this_mac(host, port) else {
        return false;
    };
    let limit = Duration::from_secs(3);
    for addr in route.addrs {
        let connect = tokio::net::TcpStream::connect(addr);
        if matches!(tokio::time::timeout(limit, connect).await, Ok(Ok(_))) {
            return true;
        }
    }
    false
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

/// Follow up to three redirects that stay on the first request's scheme, host
/// and port; a redirect anywhere else is an error, so no request or body is
/// passed on to another server.
pub fn redirects_same_origin() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let home = attempt.previous().first().cloned();
        if attempt.previous().len() > 3 {
            attempt.error("too many redirects")
        } else if home.is_some_and(|h| same_origin(&h, attempt.url())) {
            attempt.follow()
        } else {
            attempt.error("redirect to another server")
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
            ("all_proxy", url.clone()),
            ("https_proxy", url.clone()),
            ("http_proxy", url.clone()),
            // Never send loopback through the proxy (local backends/daemon).
            ("NO_PROXY", NO_PROXY_HOSTS.to_string()),
            ("no_proxy", NO_PROXY_HOSTS.to_string()),
        ],
    }
}

/// Names a program reads its proxy from, in any case. While a proxy is set,
/// a child's own settings may not replace or unset the ones from
/// [`proxy_env`].
pub fn is_proxy_env_key(k: &str) -> bool {
    matches!(
        k.to_ascii_uppercase().as_str(),
        "ALL_PROXY" | "HTTP_PROXY" | "HTTPS_PROXY" | "NO_PROXY"
    )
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
        // A sign-in, an address and a name in its xn-- form are fine.
        for ok in [
            "socks5h://user:p%40ss@127.0.0.1:9050",
            "http://[::1]:3128",
            "https://proxy.corp.example:8443/",
            "socks5h://xn--bcher-kva.example:1080",
        ] {
            assert_eq!(validate_proxy_url(ok), Ok(()), "{ok}");
        }
    }

    /// Proxy addresses the URL parser takes and the HTTP clients do not.
    const UNREADABLE_PROXIES: [&str; 6] = [
        "socks5h://127.0.0.1\u{200b}:9050",
        "socks5h://127.0.0.1\u{a0}:9050",
        "socks5://b\u{fc}cher.example:1080",
        "socks5h://pr{o}xy.example:1080",
        "http://proxy{1}.corp.example:3128",
        "https://proxy`.corp.example:3128",
    ];

    #[tokio::test]
    async fn a_proxy_the_client_cannot_read_never_means_a_direct_connection() {
        let server =
            test_support::FakeServer::start(|_| test_support::response("200 OK", b"")).await;
        let here = SocketAddr::from(([127, 0, 0, 1], server.port));
        for proxy in UNREADABLE_PROXIES {
            assert!(url::Url::parse(proxy).is_ok(), "{proxy:?}");
            let err = validate_proxy_url(proxy).unwrap_err();
            assert!(err.contains("Type the address again"), "{err}");
            // Saved by an earlier version: requests fail, none goes direct.
            set_proxy(Some(proxy.into()));
            let client = client_builder()
                .resolve("site.example", here)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let url = format!("http://site.example:{}/", server.port);
            assert!(client.get(url).send().await.is_err(), "{proxy:?}");
            assert_eq!(proxy_status().await.reachable, Some(false), "{proxy:?}");
        }
        set_proxy(None);
        assert!(server.requests().is_empty());
    }

    #[test]
    fn shell_commands_are_listed_as_not_covered_only_with_a_proxy_elsewhere() {
        let shell = |p: Option<&str>| {
            not_proxied_for(p)
                .iter()
                .any(|e| e == SHELL_VIA_REMOTE_PROXY)
        };
        assert!(!NOT_PROXIED.iter().any(|e| e.contains("shell")));
        assert!(!shell(None));
        assert!(!shell(Some("socks5h://127.0.0.1:9050")));
        assert!(!shell(Some("socks5h://localhost:9050")));
        assert!(!shell(Some("http://[::1]:3128")));
        assert!(shell(Some("http://proxy.corp.example:3128")));
        assert!(shell(Some("socks5h://10.0.0.5:1080")));
        assert_eq!(not_proxied_for(None).len(), NOT_PROXIED.len());
    }

    #[test]
    fn proxy_names_are_recognised_in_any_case() {
        for k in [
            "ALL_PROXY",
            "all_proxy",
            "Https_Proxy",
            "http_proxy",
            "no_proxy",
        ] {
            assert!(is_proxy_env_key(k), "{k}");
        }
        for k in ["PROXY", "HTTP_PROXY_USER", "PATH"] {
            assert!(!is_proxy_env_key(k), "{k}");
        }
        set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        assert!(proxy_env().iter().all(|(k, _)| is_proxy_env_key(k)));
        set_proxy(None);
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

    thread_local! {
        static ROUTE_CHANGES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn count_route_change() {
        ROUTE_CHANGES.with(|c| c.set(c.get() + 1));
    }

    #[test]
    fn watchers_hear_every_change_to_the_proxy_or_the_hold() {
        static WATCH: std::sync::Once = std::sync::Once::new();
        WATCH.call_once(|| on_route_change(count_route_change));
        let seen = || ROUTE_CHANGES.with(|c| c.get());
        set_proxy(None);
        resume_outbound();
        let start = seen();
        let tor = || Some("socks5h://127.0.0.1:9050".to_string());
        set_proxy(tor());
        assert_eq!(seen(), start + 1);
        // The same setting again, or only a confirmation, changes no route.
        set_proxy(tor());
        assert_eq!(proxy_for_save(None, None).0, tor());
        set_confirmed_proxy(tor());
        assert_eq!(seen(), start + 1);
        hold_outbound("settings could not be read");
        assert_eq!(seen(), start + 2);
        resume_outbound();
        assert_eq!(seen(), start + 3);
        proxy_for_save(Some("socks5h://127.0.0.1:9150".into()), None);
        assert_eq!(seen(), start + 4);
        set_proxy(None);
        set_confirmed_proxy(None);
        assert_eq!(seen(), start + 5);
    }

    #[test]
    fn a_save_turns_the_proxy_off_only_after_the_user_cleared_it() {
        let tor = || Some("socks5h://127.0.0.1:9050".to_string());
        set_proxy(tor());
        set_confirmed_proxy(tor());
        // Settings that lost the proxy, e.g. read from a file that failed to load.
        assert_eq!(proxy_for_save(None, None), (tor(), tor()));
        assert_eq!(proxy_url(), tor());
        // A new proxy in the settings is taken as given.
        let other = Some("socks5h://127.0.0.1:9150".to_string());
        assert_eq!(proxy_for_save(other.clone(), None).0, other);
        assert_eq!(proxy_url(), other);
        // The user's explicit choice of none sticks.
        set_proxy(None);
        set_confirmed_proxy(None);
        assert_eq!(proxy_for_save(None, Some(" ".into())), (None, None));
        assert!(!proxy_enabled());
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

    const DIRECT_CHILD: &str = "net::tests::direct_clients_in_a_proxied_environment";

    /// Runs only as the child of the test below, whose environment names a
    /// proxy: every client built without the app's proxy must connect to the
    /// site itself, never to that proxy.
    #[tokio::test]
    async fn direct_clients_in_a_proxied_environment() {
        use test_support::{response, FakeServer};
        if std::env::var("FROGLIPS_DIRECT_CHILD").is_err() {
            return;
        }
        let site = FakeServer::start(|_| response("200 OK", b"site")).await;
        let addr = SocketAddr::from(([127, 0, 0, 1], site.port));
        let url = format!("http://site.invalid:{}/", site.port);
        let route = Route {
            proxy: None,
            addrs: vec![addr],
        };
        static SHARED: SharedClient = SharedClient::new(|b| b.timeout(Duration::from_secs(5)));
        let shared = SHARED
            .get()
            .unwrap()
            .get(format!("http://127.0.0.1:{}/", site.port));
        let clients = [
            client_builder()
                .resolve("site.invalid", addr)
                .build()
                .unwrap(),
            pinned_client("site.invalid", &route, Duration::from_secs(5)).unwrap(),
        ];
        for client in clients {
            let body = client.get(&url).send().await.unwrap().text().await.unwrap();
            assert_eq!(body, "site");
        }
        let body = shared.send().await.unwrap().text().await.unwrap();
        assert_eq!(body, "site");
        assert_eq!(site.requests().len(), 3);
    }

    #[tokio::test]
    async fn proxies_from_outside_the_app_are_not_used() {
        use test_support::{response, FakeServer};
        let proxy = FakeServer::start(|_| response("200 OK", b"proxy")).await;
        let via = format!("http://127.0.0.1:{}", proxy.port);
        let mut cmd = tokio::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", DIRECT_CHILD, "--nocapture", "--test-threads=1"])
            .env("FROGLIPS_DIRECT_CHILD", "1")
            .env_remove("NO_PROXY")
            .env_remove("no_proxy");
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "all_proxy",
        ] {
            cmd.env(key, &via);
        }
        let out = cmd.output().await.unwrap();
        let log = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{log}");
        assert!(log.contains("1 passed"), "{log}");
        assert!(proxy.requests().is_empty(), "{:?}", proxy.requests());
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

    /// A local server's redirect is followed on the same server only; one to
    /// another server, also on this Mac, gets neither the request nor its body.
    #[tokio::test]
    async fn local_clients_follow_redirects_on_the_same_server_only() {
        use test_support::{response, FakeServer};
        let other = FakeServer::start(|_| response("200 OK", b"elsewhere")).await;
        let to_other = format!("http://127.0.0.1:{}/took", other.port);
        let server = FakeServer::start(move |req| {
            if req.starts_with("POST /away ") {
                response(
                    &format!("307 Temporary Redirect\r\nLocation: {to_other}"),
                    b"",
                )
            } else if req.starts_with("POST /moved ") {
                response("307 Temporary Redirect\r\nLocation: /here", b"")
            } else {
                response("200 OK", b"here")
            }
        })
        .await;
        let base = format!("http://127.0.0.1:{}", server.port);
        let client = loopback_client_builder().build().unwrap();
        let moved = client
            .post(format!("{base}/moved"))
            .body("chat")
            .send()
            .await;
        assert_eq!(moved.unwrap().text().await.unwrap(), "here");
        assert!(client
            .post(format!("{base}/away"))
            .body("chat")
            .send()
            .await
            .is_err());
        let blocking = format!("{base}/away");
        let refused = tokio::task::spawn_blocking(move || {
            let client = loopback_blocking_client_builder().build().unwrap();
            client.post(blocking).body("chat").send().is_err()
        })
        .await
        .unwrap();
        assert!(refused);
        assert!(other.requests().is_empty(), "{:?}", other.requests());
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

    /// Every address a key may reach over plain http is reached without the
    /// proxy, so the key never leaves this Mac; any other goes to the proxy.
    #[tokio::test]
    async fn a_key_over_plain_http_never_goes_to_the_proxy() {
        use test_support::{response, FakeServer};
        let site = FakeServer::start(|_| response("200 OK", b"here")).await;
        let proxy = FakeServer::as_proxy(|_| response("200 OK", b"proxy")).await;
        let client = client_builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let port = site.port;
        for host in [
            "127.0.0.1",
            "localhost",
            "localhost.",
            "LocalHost",
            "app.localhost",
            "127.0.0.2",
            "127.1.2.3",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "[0:0:0:0:0:ffff:7f00:1]",
        ] {
            let url = url::Url::parse(&format!("http://{host}:{port}/k")).unwrap();
            assert!(key_may_travel(&url), "{host}");
            if let Ok(r) = client.get(url).send().await {
                assert_eq!(r.text().await.unwrap(), "here", "{host}");
            }
            assert!(proxy.requests().is_empty(), "{host} went to the proxy");
        }
        for host in ["api.example.com", "192.168.1.5", "10.0.0.1", "[fe80::1]"] {
            let url = url::Url::parse(&format!("http://{host}:{port}/k")).unwrap();
            assert!(!key_may_travel(&url), "{host}");
            let r = client.get(url).send().await.unwrap();
            assert_eq!(r.text().await.unwrap(), "proxy", "{host}");
        }
        assert_eq!(proxy.requests().len(), 4);
        assert!(site.requests().len() >= 4);
    }

    #[tokio::test]
    async fn an_unusable_proxy_address_sends_nothing_direct() {
        use test_support::{response, FakeServer};
        let site = FakeServer::start(|_| response("200 OK", b"here")).await;
        set_proxy(Some("socks5h://".into()));
        set_confirmed_proxy(Some("socks5h://".into()));
        let client = client_builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let away = format!("http://site.example:{}/", site.port);
        assert!(client.get(away).send().await.is_err());
        let here = format!("http://localhost:{}/", site.port);
        assert_eq!(
            client.get(here).send().await.unwrap().text().await.unwrap(),
            "here"
        );
        set_proxy(None);
        set_confirmed_proxy(None);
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
            "probes of the local Ollama service",
        ),
        (
            "src/listener.rs",
            "TcpStream::connect_timeout(",
            "whether a port of this Mac's loopback answers",
        ),
        (
            "src/mcp/mod.rs",
            ".to_socket_addrs()",
            "MCP address checks, only when no proxy looks names up",
        ),
        (
            "src/messaging/email.rs",
            "async_imap::Client::new(tls)",
            "an IMAP session over a stream from transport::dial",
        ),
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
            r"\b(Client::(builder|new|default)|ClientBuilder::(new|default)|",
            r"reqwest(013)?::(blocking::)?get|connect_async\w*|TcpStream::connect\w*|",
            r"TcpSocket|UdpSocket::bind|lookup_host|to_socket_addrs|(Async)?SmtpTransport|",
            r"async_imap::connect|ureq::|isahc::|attohttpc::)",
            // A name for the client type, or a client from Default.
            r"|\btype\s+\w+\s*=\s*(\w+::)*Client(Builder)?\s*;",
            r"|\bClient(Builder)?\s*=\s*Default::default\(\)",
        ))
        .unwrap()
    }

    /// The lines of `text` outside test code that may connect on their own:
    /// the calls above, a failed client build falling back to a default
    /// client, and a client field filled in by `#[derive(Default)]`.
    fn direct_connections(text: &str) -> Vec<(usize, String)> {
        let direct = direct_connection_pattern();
        let fallback = regex::Regex::new(r"\.build\(\)\s*\.unwrap_or_default\(\)").unwrap();
        let client_field =
            regex::Regex::new(r"^(pub(\([\w:]+\))?\s+)?\w+\s*:\s*(\w+::)*Client\s*,?$").unwrap();
        let tuple_client =
            regex::Regex::new(r"struct\s+\w+\s*\(\s*(pub\s+)?(\w+::)*Client\s*\)").unwrap();
        let struct_start = regex::Regex::new(r"^(pub(\([\w:]+\))?\s+)?struct\s").unwrap();
        let lines = non_test_lines(text);
        let mut out = Vec::new();
        let mut derives_default = false;
        let mut in_default_struct = false;
        let mut prev = "";
        for &(n, line) in &lines {
            let code = line.trim();
            if code.starts_with("//") {
                continue;
            }
            let joined = format!("{}{code}", prev.trim());
            if code.starts_with("#[derive(") {
                derives_default = code.contains("Default");
            } else if struct_start.is_match(code) {
                in_default_struct = derives_default && code.ends_with('{');
                if derives_default && tuple_client.is_match(code) {
                    out.push((n, code.to_string()));
                }
                derives_default = false;
            } else if !code.starts_with("#[") {
                derives_default = false;
            }
            if in_default_struct && code == "}" {
                in_default_struct = false;
            }
            let field = in_default_struct && client_field.is_match(code);
            if direct.is_match(code) || fallback.is_match(&joined) || field {
                out.push((n, code.to_string()));
            }
            prev = line;
        }
        out
    }

    #[test]
    fn the_connection_check_sees_the_usual_ways_to_connect() {
        for line in [
            "let c = reqwest::Client::builder().build();",
            "let c = reqwest::Client::default();",
            "let b = reqwest::ClientBuilder::default();",
            "std::net::TcpStream::connect_timeout(&a, t)",
            "tokio_tungstenite::connect_async_tls_with_config(url, None, false, None)",
            "let s = tokio::net::TcpSocket::new_v4()?;",
            "AsyncSmtpTransport::<Tokio1Executor>::relay(&host)",
            "let r = ureq::get(url).call();",
            "type Http = reqwest::Client;",
            "let c: reqwest::Client = Default::default();",
            "let c = net::client_builder().build().unwrap_or_default();",
            "let c = net::client_builder()\n    .build()\n    .unwrap_or_default();",
            "#[derive(Default)]\nstruct S {\n    http: reqwest::Client,\n}",
            "#[derive(Clone, Default)]\n#[allow(dead_code)]\npub struct S(reqwest::Client);",
            "#[derive(Default)]\npub(super) struct S {\n    pub http: reqwest::blocking::Client,\n}",
        ] {
            assert_eq!(direct_connections(line).len(), 1, "{line}");
        }
        for line in [
            "let c = crate::net::client_builder().build()?;",
            "let n = s.parse::<u32>().unwrap_or_default();",
            "#[derive(Default)]\nstruct S {\n    http: Option<reqwest::Client>,\n}",
            "#[derive(Clone)]\nstruct S {\n    http: reqwest::Client,\n}",
            "// reqwest::Client::new() is not used here",
        ] {
            assert!(direct_connections(line).is_empty(), "{line}");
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
            for (n, line) in direct_connections(text) {
                let allowed = OWN_CONNECTIONS
                    .iter()
                    .position(|(p, call, _)| rel.starts_with(p) && line.contains(call));
                match allowed {
                    Some(i) => used[i] = true,
                    None => found.push(format!("{rel}:{n}: {line}")),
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
        let mut windows = 0;
        for entry in std::fs::read_dir(root.join("capabilities")).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "json") {
                windows += 1;
                let caps = std::fs::read_to_string(&path).unwrap();
                assert!(
                    !caps.contains("updater:"),
                    "{}: updates run through app commands",
                    path.display()
                );
            }
        }
        assert!(windows > 0, "no capability files found");
    }
}
