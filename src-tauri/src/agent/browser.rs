//! Browser automation tools (CDP via `chromiumoxide`).
//!
//! Behind the `browser-automation` Cargo feature, which release builds turn on.
//! When the feature is off, every entry point returns a polite error so the
//! rest of the build is unaffected.
//!
//! ## Safety model
//!
//! - URLs passed to `browser_navigate` must pass the same checks as
//!   `agent::web::web_fetch`: http(s) or `data:`, a web port, and a public
//!   address. That gives a clear error before Chrome starts.
//! - Chrome itself connects only through a [`crate::net::Relay`] on loopback:
//!   every connection it opens, including redirects, subresources, iframes and
//!   WebSockets, is checked there like a web-tool request and made to the
//!   address that was checked, or through the proxy from the Privacy panel.
//!   Chrome looks up no names itself, and loopback goes through the relay too.
//! - The browser binary is **not** bundled — chromiumoxide spawns whatever
//!   Chrome/Chromium it finds on `PATH`. The tool description surfaces this.
//! - One persistent browser instance per process. The page is treated like a
//!   REPL — agent can navigate, click, fill, screenshot. `browser_close`
//!   drops the instance. The Tauri exit handler also force-closes on app
//!   shutdown via [`shutdown_browser`].
//! - The address of the open page is checked again before and after every
//!   action, because a page can navigate on its own or after a click.
//! - Once a run holds content it did not write, the main frame is held to the
//!   site it opened: a move to another site is stopped before it is sent and
//!   comes back to the agent as `redirect_to`.
//! - Typing and clicking name the page they are for (the one the approval
//!   showed). If the tab is on another site by then, nothing is typed or
//!   clicked.
//! - A web app on this Mac opens only at an address a person approved for that
//!   call ([`navigate_local_app`]). The Chrome started for it reaches that one
//!   port and public sites, stays on the app, and is replaced before any other
//!   address is opened. Public content the app's own page embeds can reach that
//!   port too, as in any browser.
//! - There is no other escape hatch. No `skip_safety`, no `--no-sandbox` flag
//!   plumbed in.

use serde::Serialize;

use super::fs::{err_string, ToolError};

#[derive(Serialize, Debug)]
pub struct BrowserNavigateResult {
    pub status: u16,
    pub title: String,
    pub url: String,
    /// PNG screenshot of the loaded page, base64-encoded. Empty on disabled
    /// builds.
    pub screenshot_base64: String,
    /// Set when the page tried to move to another site while the session was
    /// held to its own site; that address was not opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_to: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct BrowserOkResult {
    pub ok: bool,
    /// As [`BrowserNavigateResult::redirect_to`], for a move the action caused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_to: Option<String>,
}

/// Whether the page may move its main frame to `next` while the session is
/// held to the site `held` (None = not held). Addresses that load nothing from
/// the network (about:, data:, error pages) always may.
#[allow(dead_code)] // tests + enabled-backend reach this; disabled-backend doesn't.
pub(crate) fn main_frame_move_allowed(held: Option<&str>, next: &str) -> bool {
    let Some(site) = held else {
        return true;
    };
    match url::Url::parse(next) {
        Ok(u) if u.scheme() == "http" || u.scheme() == "https" => {
            super::web::same_site_host(site, u.host_str().unwrap_or(""))
        }
        Ok(_) => true,
        Err(_) => false,
    }
}

/// Whether the open page is still where a call was meant for: the same scheme,
/// host and port for a web page, the same address for any other.
#[allow(dead_code)] // tests + enabled-backend reach this; disabled-backend doesn't.
pub(crate) fn same_place(meant: &str, now: &str) -> bool {
    let web = |u: &url::Url| matches!(u.scheme(), "http" | "https");
    match (url::Url::parse(meant), url::Url::parse(now)) {
        (Ok(a), Ok(b)) if web(&a) && web(&b) => a.origin() == b.origin(),
        _ => meant == now,
    }
}

#[derive(Serialize, Debug)]
pub struct BrowserScreenshotResult {
    pub base64: String,
}

#[derive(Serialize, Debug)]
pub struct BrowserTextResult {
    pub text: String,
}

// ─── SSRF pre-flight (shared between enabled / disabled builds so tests can
// exercise it without compiling chromiumoxide) ─────────────────────────────

/// Check a URL the agent wants to open, with the rules of `web_fetch`.
/// `data:` URLs carry their content and reach nothing themselves.
#[allow(dead_code)] // tests + enabled-backend reach this; disabled-backend doesn't.
pub async fn validate_navigate_url(url_str: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(url_str)
        .map_err(|e| err_string(ToolError::invalid(format!("bad url: {e}"))))?;
    match url.scheme() {
        "http" | "https" => {
            super::web::route_public(&url, &super::web::web_port_allowed).await?;
        }
        "data" => {}
        other => {
            return Err(err_string(ToolError::invalid(format!(
                "scheme '{other}' not allowed (use http/https/data:)"
            ))));
        }
    }
    Ok(url)
}

/// [`validate_navigate_url`] in a session whose approved web app on this Mac is
/// at `app_port`, where that app's pages are allowed too.
#[allow(dead_code)]
async fn validate_page_url(url_str: &str, app_port: Option<u16>) -> Result<(), String> {
    if let (Some(port), Ok(url)) = (app_port, url::Url::parse(url_str)) {
        if super::web::local_app_port(&url).is_ok_and(|p| p == port) {
            return Ok(());
        }
    }
    validate_navigate_url(url_str).await.map(|_| ())
}

/// Chrome flags that send every connection through the relay on `relay_port`.
#[allow(dead_code)]
fn chrome_network_args(relay_port: u16) -> Vec<String> {
    vec![
        format!("--proxy-server=socks5://127.0.0.1:{relay_port}"),
        // Chrome sends loopback addresses directly unless told otherwise.
        "--proxy-bypass-list=<-loopback>".to_string(),
        // Names go to the relay; Chrome looks nothing up itself.
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".to_string(),
        // WebRTC and QUIC could otherwise connect around the relay.
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp".to_string(),
        "--disable-quic".to_string(),
    ]
}

/// The port Chrome's DevTools endpoint listens on, on 127.0.0.1. Fixed, so
/// it is held back from every shell, code and AppleScript child from the
/// app's start, also from one started before Chrome.
#[cfg(feature = "browser-automation")]
pub const DEVTOOLS_PORT: u16 = 41923;

/// Hold Chrome's DevTools port back from shell, code and AppleScript
/// children; called at the app's start and before every launch.
#[cfg(feature = "browser-automation")]
pub fn reserve_devtools_port() {
    crate::agent::shell::set_model_server_port("browser", Some(DEVTOOLS_PORT));
}

#[cfg(feature = "browser-automation")]
mod backend {
    use super::*;
    use chromiumoxide::browser::{Browser, BrowserConfig};
    use chromiumoxide::page::Page;
    use futures_util::StreamExt;
    use once_cell::sync::Lazy;
    use std::time::Duration;
    use tokio::sync::Mutex;

    struct Session {
        browser: Browser,
        page: Page,
        /// Detached handler task we need to drop on close so the websocket
        /// pump shuts down cleanly.
        handler: tokio::task::JoinHandle<()>,
        /// Task that decides every main-frame page load (see [`hold_site`]).
        nav_guard: tokio::task::JoinHandle<()>,
        /// Every connection Chrome makes goes through this; dropping it ends
        /// them all.
        _relay: crate::net::Relay,
        /// The proxy setting this Chrome was started under.
        proxy: Option<String>,
        /// The port of the web app on this Mac this Chrome may reach.
        app_port: Option<u16>,
    }

    static SESSION: Lazy<Mutex<Option<Session>>> = Lazy::new(|| Mutex::new(None));

    /// The site page loads are held to, and the first address refused since
    /// it was last read.
    #[derive(Default)]
    struct SiteHold {
        site: Option<String>,
        refused: Option<String>,
        /// Main-frame page loads let through, ever.
        loads: u64,
    }

    static HOLD: Lazy<std::sync::Mutex<SiteHold>> =
        Lazy::new(|| std::sync::Mutex::new(SiteHold::default()));

    fn hold() -> std::sync::MutexGuard<'static, SiteHold> {
        HOLD.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Hold page loads to `site` (None = release), forgetting earlier refusals.
    fn hold_site(site: Option<String>) {
        let mut h = hold();
        h.site = site;
        h.refused = None;
    }

    /// The address refused since the last call, if any.
    pub(super) fn take_refused() -> Option<String> {
        hold().refused.take()
    }

    async fn address(page: &Page) -> String {
        page.url().await.ok().flatten().unwrap_or_default()
    }

    /// Error unless the tab is still on the site of `meant`, the page the call
    /// was for. With `stay_on_host`, page loads are held to that site first,
    /// unless they are held already, so the page cannot leave it afterwards.
    async fn hold_to_page(page: &Page, meant: &str, stay_on_host: bool) -> Result<(), String> {
        let before = hold().site.clone();
        if stay_on_host && before.is_none() {
            let site = url::Url::parse(meant)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_default();
            hold().site = Some(site);
        }
        let now = address(page).await;
        if same_place(meant, &now) {
            return Ok(());
        }
        hold().site = before;
        let site = url::Url::parse(&now)
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https"))
            .map_or("another page".to_string(), |u| {
                u.origin().ascii_serialization()
            });
        Err(err_string(ToolError::invalid(format!(
            "nothing was typed or clicked: the tab is on {site} now, which is not where this \
             call was for. Look at it with browser_get_text, then send the call again"
        ))))
    }

    /// Pause every document load and let a main-frame one go ahead only when
    /// [`main_frame_move_allowed`] says so; a refused one fails in the browser
    /// before any request is sent. Covers HTTP redirects, refreshes and
    /// script-driven moves alike.
    async fn install_nav_guard(page: &Page) -> Result<tokio::task::JoinHandle<()>, String> {
        use chromiumoxide::cdp::browser_protocol::fetch::{
            ContinueRequestParams, EnableParams, EventRequestPaused, FailRequestParams,
            RequestPattern, RequestStage,
        };
        use chromiumoxide::cdp::browser_protocol::network::{ErrorReason, ResourceType};
        let fail = |e: chromiumoxide::error::CdpError| {
            err_string(ToolError::io(format!("browser page-load guard: {e}")))
        };
        let mut events = page
            .event_listener::<EventRequestPaused>()
            .await
            .map_err(fail)?;
        let pattern = RequestPattern {
            url_pattern: Some("*".into()),
            resource_type: Some(ResourceType::Document),
            request_stage: Some(RequestStage::Request),
        };
        page.execute(EnableParams {
            patterns: Some(vec![pattern]),
            handle_auth_requests: None,
        })
        .await
        .map_err(fail)?;
        let page = page.clone();
        Ok(tokio::spawn(async move {
            while let Some(ev) = events.next().await {
                // An unknown main frame counts as the main frame.
                let main = page.mainframe().await.ok().flatten();
                let in_main = main.as_ref().is_none_or(|m| *m == ev.frame_id);
                let allowed = !in_main || {
                    let h = hold();
                    main_frame_move_allowed(h.site.as_deref(), &ev.request.url)
                };
                if allowed {
                    if in_main {
                        hold().loads += 1;
                    }
                    let _ = page
                        .execute(ContinueRequestParams::new(ev.request_id.clone()))
                        .await;
                } else {
                    hold().refused.get_or_insert_with(|| ev.request.url.clone());
                    // Aborted, not blocked: the page stays as it is instead of
                    // giving way to an error page.
                    let _ = page
                        .execute(FailRequestParams::new(
                            ev.request_id.clone(),
                            ErrorReason::Aborted,
                        ))
                        .await;
                }
            }
        }))
    }

    /// Whether the Chrome process is still there (it can crash or be killed
    /// between two calls).
    fn is_running(browser: &mut Browser) -> bool {
        matches!(browser.try_wait(), Ok(None))
    }

    async fn close_session(session: &mut Session) {
        // A Chrome that already exited has nothing left to answer a close.
        if is_running(&mut session.browser) {
            let _ = session.browser.close().await;
        }
        let _ = session.browser.wait().await;
        session.handler.abort();
        session.nav_guard.abort();
    }

    /// The Chrome settings every session starts from: certificate errors stop
    /// the load, DevTools listens on [`DEVTOOLS_PORT`], and the profile (with
    /// the file naming that port) is in `profile`, which the agent sandbox can
    /// neither read nor write.
    pub(super) fn config_builder(
        profile: &std::path::Path,
    ) -> chromiumoxide::browser::BrowserConfigBuilder {
        BrowserConfig::builder()
            .respect_https_errors()
            .port(DEVTOOLS_PORT)
            .user_data_dir(profile)
            .request_timeout(Duration::from_secs(30))
    }

    /// Where Chrome's DevTools endpoint must listen.
    fn devtools_addr() -> std::net::SocketAddr {
        std::net::SocketAddr::from(([127, 0, 0, 1], DEVTOOLS_PORT))
    }

    /// Err, naming what holds it, unless Chrome can listen on
    /// [`devtools_addr`] (binding beside a listener on every address, as
    /// Chrome does).
    pub(super) fn devtools_port_free() -> Result<(), String> {
        let at = devtools_addr();
        let Err(e) = std::net::TcpListener::bind(at) else {
            return Ok(());
        };
        let who = crate::listener::listening_pids(DEVTOOLS_PORT)
            .into_iter()
            .filter_map(crate::listener::identity)
            .map(|h| format!("{} (process {})", h.exe.display(), h.pid))
            .collect::<Vec<_>>();
        let who = if who.is_empty() {
            format!("a program Froglips cannot name holds it ({e})")
        } else {
            format!("{} holds it", who.join(", "))
        };
        Err(err_string(ToolError::io(format!(
            "Chrome was not started: the browser tool's DevTools address {at} is in use, and \
             {who}. Quit that program (a Chrome left from an earlier session can be quit \
             too), then try again"
        ))))
    }

    /// The private Chrome profile, in the app's state folder. Without one,
    /// Chrome does not start.
    fn profile_dir() -> Result<std::path::PathBuf, String> {
        crate::util::app_state_dir()
            .map(|d| d.join("browser-profile"))
            .map_err(|e| err_string(ToolError::io(format!("browser profile: {e}"))))
    }

    /// The address of the DevTools endpoint at `ws`, a
    /// `ws://127.0.0.1:PORT/...` address.
    pub(super) fn devtools_at(ws: &str) -> Option<std::net::SocketAddr> {
        let url = url::Url::parse(ws).ok()?;
        let ip = url.host_str()?.trim_matches(['[', ']']).parse().ok()?;
        Some(std::net::SocketAddr::new(ip, url.port()?))
    }

    /// Lock the session, starting Chrome again unless it still runs under
    /// the current proxy setting and may reach exactly `app_port` of this Mac.
    /// A new one also has none of the old one's open connections.
    async fn ensure_session(
        app_port: Option<u16>,
    ) -> Result<tokio::sync::MutexGuard<'static, Option<Session>>, String> {
        let proxy = crate::net::proxy_url();
        let mut guard = SESSION.lock().await;
        if guard.as_mut().is_some_and(|s| {
            s.proxy == proxy && s.app_port == app_port && is_running(&mut s.browser)
        }) {
            return Ok(guard);
        }
        if let Some(mut old) = guard.take() {
            close_session(&mut old).await;
        }
        crate::net::check_tunnel_proxy()
            .map_err(|e| err_string(ToolError::invalid(format!("browser tool: {e}"))))?;
        // Shell, code and AppleScript children may not reach the DevTools
        // port, which is fixed so that holds for children started earlier.
        reserve_devtools_port();
        devtools_port_free()?;
        let relay = crate::net::Relay::start(super::super::web::web_port_allowed, app_port)
            .await
            .map_err(|e| err_string(ToolError::io(format!("browser relay: {e}"))))?;
        let mut builder = config_builder(&profile_dir()?);
        for arg in chrome_network_args(relay.port()) {
            builder = builder.arg(arg);
        }
        let config = builder
            .build()
            .map_err(|e| err_string(ToolError::io(format!("browser config: {e}"))))?;
        let (browser, mut handler) = Browser::launch(config).await.map_err(|e| {
            err_string(ToolError::io(format!(
                "could not launch Chrome (is it installed and on PATH?): {e}"
            )))
        })?;
        // Only on the address held back from the sandbox's children.
        let at = devtools_at(browser.websocket_address());
        if at != Some(devtools_addr()) {
            let mut browser = browser;
            let _ = browser.close().await;
            let _ = browser.wait().await;
            return Err(err_string(ToolError::io(format!(
                "Chrome's DevTools endpoint is not on {} (it reported {}), so Chrome was \
                 closed. Quit any program using that port, then try again",
                devtools_addr(),
                browser.websocket_address()
            ))));
        }
        let task = tokio::spawn(async move {
            while let Some(ev) = handler.next().await {
                // Swallow handler errors — they'd otherwise spam the log
                // and the browser becomes unusable anyway when the
                // underlying ws goes away.
                let _ = ev;
            }
        });
        let page = match browser.new_page("about:blank").await {
            Ok(p) => p,
            Err(e) => {
                let mut browser = browser;
                let _ = browser.close().await;
                let _ = browser.wait().await;
                task.abort();
                return Err(err_string(ToolError::io(format!("new page: {e}"))));
            }
        };
        let nav_guard = match install_nav_guard(&page).await {
            Ok(t) => t,
            Err(e) => {
                let mut browser = browser;
                let _ = browser.close().await;
                let _ = browser.wait().await;
                task.abort();
                return Err(e);
            }
        };
        *guard = Some(Session {
            browser,
            page,
            handler: task,
            nav_guard,
            _relay: relay,
            proxy,
            app_port,
        });
        Ok(guard)
    }

    /// Error unless the open page is one the agent may see: an allowed web
    /// address, a `data:` page or a blank one. A page that is not is left.
    async fn check_page(session: &Session) -> Result<(), String> {
        let current = session.page.url().await.ok().flatten().unwrap_or_default();
        let allowed = match current.as_str() {
            "" | "about:blank" => Ok(()),
            u if u.starts_with("data:") => Ok(()),
            u => validate_page_url(u, session.app_port).await,
        };
        if let Err(e) = allowed {
            let _ = session.page.goto("about:blank").await;
            return Err(err_string(ToolError::PermissionDenied {
                message: format!("the page moved to a blocked address: {e}"),
            }));
        }
        Ok(())
    }

    /// Run one action on the open page, checking where the page is before and
    /// after, so nothing from a blocked page reaches the agent.
    async fn on_page<T>(
        act: impl for<'a> FnOnce(
            &'a Page,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T, String>> + Send + 'a>,
        >,
    ) -> Result<T, String> {
        let guard = lock_session().await;
        let session = guard.as_ref().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no browser session — call browser_navigate first",
            ))
        })?;
        check_page(session).await?;
        let out = act(&session.page).await?;
        check_page(session).await?;
        Ok(out)
    }

    /// Lock an EXISTING session for a follow-up action (click/fill/etc) without
    /// launching one — those ops only make sense after a `browser_navigate`.
    async fn lock_session() -> tokio::sync::MutexGuard<'static, Option<Session>> {
        SESSION.lock().await
    }

    pub async fn navigate(
        url_str: String,
        stay_on_host: bool,
    ) -> Result<BrowserNavigateResult, String> {
        crate::agent::web::agent_url(&url_str)?;
        let url = validate_navigate_url(&url_str).await?;
        open(url, stay_on_host, None).await
    }

    /// Open a page of a web app on this Mac, at an address a person approved.
    /// The page is held to this Mac, so no other site runs in this Chrome's
    /// main frame.
    pub async fn navigate_local_app(url_str: String) -> Result<BrowserNavigateResult, String> {
        let url = crate::agent::web::agent_url(&url_str)?;
        let port = crate::agent::web::local_app_port(&url)?;
        let answers = crate::net::answers_on_this_mac(url.host_str().unwrap_or(""), port).await;
        if !answers {
            return Err(err_string(ToolError::io(format!(
                "nothing answered at {url}: is the web app running?"
            ))));
        }
        open(url, true, Some(port)).await
    }

    async fn open(
        url: url::Url,
        stay_on_host: bool,
        app_port: Option<u16>,
    ) -> Result<BrowserNavigateResult, String> {
        let mut guard = ensure_session(app_port).await?;
        let session = guard
            .as_mut()
            .ok_or_else(|| err_string(ToolError::io("the browser did not start")))?;
        // With `stay_on_host`, the page may not move itself to another site.
        hold_site(stay_on_host.then(|| url.host_str().unwrap_or("").to_string()));
        let loaded = match session.page.goto(url.as_str()).await {
            Ok(resp) => resp.wait_for_navigation().await.map(|_| ()),
            Err(e) => Err(e),
        };
        if let Some(target) = take_refused() {
            let _ = session.page.goto("about:blank").await;
            return Ok(BrowserNavigateResult {
                status: 0,
                title: String::new(),
                url: url.to_string(),
                screenshot_base64: String::new(),
                redirect_to: Some(target),
            });
        }
        loaded.map_err(|e| err_string(ToolError::io(format!("navigate: {e}"))))?;
        let title = session
            .page
            .get_title()
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        // Page title is attacker-controlled external content — scan + DATA-fence
        // before it re-enters the loop (matches browser_get_text).
        let (title, _n) = crate::agent::injection_scan::scan_and_wrap(&title);
        let landed = session
            .page
            .url()
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| url.to_string());
        // The relay already refused anything outside the rules; this check
        // turns a blocked landing page into a clear error.
        if landed.starts_with("http") {
            if let Err(e) = validate_page_url(&landed, app_port).await {
                let _ = session.page.goto("about:blank").await;
                return Err(err_string(ToolError::PermissionDenied {
                    message: format!("navigation redirected to a blocked address: {e}"),
                }));
            }
        }
        // Best-effort response status — chromiumoxide doesn't surface this
        // from `goto` cleanly without subscribing to Network events first.
        // Report 200 for http(s) (page loaded) and 0 for non-network schemes.
        let status = if url.scheme() == "data" { 0 } else { 200 };
        let png = session
            .page
            .screenshot(chromiumoxide::page::ScreenshotParams::default())
            .await
            .unwrap_or_default();
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(png);
        Ok(BrowserNavigateResult {
            status,
            title,
            url: landed,
            screenshot_base64: b64,
            redirect_to: take_refused(),
        })
    }

    async fn find(page: &Page, selector: &str) -> Result<chromiumoxide::element::Element, String> {
        page.find_element(selector.to_string()).await.map_err(|e| {
            err_string(ToolError::invalid(format!(
                "selector '{selector}' not found: {e}"
            )))
        })
    }

    /// Which document the page shows, and whether it has finished loading.
    async fn document(page: &Page) -> Option<(f64, bool)> {
        let js = "[performance.timeOrigin, document.readyState === 'complete']";
        let seen = tokio::time::timeout(Duration::from_secs(1), page.evaluate(js)).await;
        seen.ok()?.ok()?.into_value().ok()
    }

    /// Run `act`, then wait for a page load it starts to be refused or to
    /// finish, so the next call sees the page it led to.
    async fn act_and_settle(
        page: &Page,
        act: impl std::future::Future<Output = Result<(), String>>,
    ) -> Result<(), String> {
        let before = document(page).await.map(|d| d.0);
        let loads = hold().loads;
        act.await?;
        let acted = std::time::Instant::now();
        while acted.elapsed() < Duration::from_secs(8) {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if hold().refused.is_some() {
                break;
            }
            let loading = hold().loads != loads;
            let arrived =
                matches!(document(page).await, Some((origin, true)) if Some(origin) != before);
            if arrived || (!loading && acted.elapsed() > Duration::from_millis(400)) {
                break;
            }
        }
        Ok(())
    }

    /// The address of the open page, or None when no page is open.
    pub async fn open_page() -> Option<String> {
        let guard = lock_session().await;
        Some(address(&guard.as_ref()?.page).await)
    }

    pub async fn click(
        selector: String,
        meant: String,
        stay_on_host: bool,
    ) -> Result<BrowserOkResult, String> {
        on_page(|page| {
            Box::pin(async move {
                let el = find(page, &selector).await?;
                hold_to_page(page, &meant, stay_on_host).await?;
                act_and_settle(page, async {
                    el.click()
                        .await
                        .map_err(|e| err_string(ToolError::io(format!("click: {e}"))))?;
                    Ok(())
                })
                .await
            })
        })
        .await?;
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: take_refused(),
        })
    }

    pub async fn click_stop(selector: String) -> Result<Option<&'static str>, String> {
        on_page(|page| {
            Box::pin(async move {
                let local = url::Url::parse(&address(page).await).is_ok_and(|u| {
                    matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                });
                if local {
                    return Ok(None);
                }
                let el = find(page, &selector).await?;
                let seen = el
                    .call_js_fn(
                        "function() { const b = this.closest('button, input, a, [role=button], \
                         summary, label') || this; const sends = !!b.form && \
                         (b.type === 'submit' || b.type === 'image'); return JSON.stringify([\
                         [b.innerText, b.value, b.ariaLabel, b.title].filter(Boolean).join(' ')\
                         .slice(0, 300), sends]); }",
                        false,
                    )
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("read: {e}"))))?;
                let text = seen
                    .result
                    .value
                    .and_then(|v| v.as_str().map(str::to_string));
                let (label, submits): (String, bool) = text
                    .and_then(|t| serde_json::from_str(&t).ok())
                    .ok_or_else(|| err_string(ToolError::io("the button could not be read")))?;
                Ok(crate::agent::full_access::click_stop(&label, submits))
            })
        })
        .await
    }

    pub async fn fill(
        selector: String,
        value: String,
        meant: String,
        stay_on_host: bool,
    ) -> Result<BrowserOkResult, String> {
        on_page(|page| {
            Box::pin(async move {
                let el = find(page, &selector).await?;
                hold_to_page(page, &meant, stay_on_host).await?;
                act_and_settle(page, async {
                    el.click()
                        .await
                        .map_err(|e| err_string(ToolError::io(format!("focus: {e}"))))?;
                    el.type_str(&value)
                        .await
                        .map_err(|e| err_string(ToolError::io(format!("type: {e}"))))?;
                    Ok(())
                })
                .await
            })
        })
        .await?;
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: take_refused(),
        })
    }

    pub async fn screenshot() -> Result<BrowserScreenshotResult, String> {
        let png = on_page(|page| {
            Box::pin(async move {
                page.screenshot(chromiumoxide::page::ScreenshotParams::default())
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("screenshot: {e}"))))
            })
        })
        .await?;
        use base64::Engine;
        Ok(BrowserScreenshotResult {
            base64: base64::engine::general_purpose::STANDARD.encode(png),
        })
    }

    pub async fn get_text(selector: Option<String>) -> Result<BrowserTextResult, String> {
        let sel = selector.unwrap_or_else(|| "body".into());
        let text = on_page(|page| {
            Box::pin(async move {
                let text = find(page, &sel)
                    .await?
                    .inner_text()
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("inner_text: {e}"))))?
                    .unwrap_or_default();
                Ok(text)
            })
        })
        .await?;
        // Cap the response so a giant page doesn't blow the context. Cut on a
        // character boundary.
        const MAX: usize = 65_536;
        let truncated_text = if text.len() > MAX {
            let mut cut = MAX;
            while cut > 0 && !text.is_char_boundary(cut) {
                cut -= 1;
            }
            format!("{}…[truncated {} bytes]", &text[..cut], text.len() - cut)
        } else {
            text
        };
        // Page text is untrusted external content — scan for prompt-injection
        // patterns and wrap with a DATA-only marker before returning.
        let (truncated_text, _n) = crate::agent::injection_scan::scan_and_wrap(&truncated_text);
        Ok(BrowserTextResult {
            text: truncated_text,
        })
    }

    pub async fn close() -> Result<BrowserOkResult, String> {
        let mut guard = SESSION.lock().await;
        if let Some(mut session) = guard.take() {
            close_session(&mut session).await;
        }
        hold_site(None);
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: None,
        })
    }

    pub async fn shutdown() {
        let mut guard = SESSION.lock().await;
        if let Some(mut session) = guard.take() {
            close_session(&mut session).await;
        }
    }

    /// The open session's DevTools address and profile folder.
    #[cfg(test)]
    pub(super) async fn open_session() -> Option<(std::net::SocketAddr, std::path::PathBuf)> {
        let guard = SESSION.lock().await;
        let at = devtools_at(guard.as_ref()?.browser.websocket_address())?;
        Some((at, profile_dir().ok()?))
    }
}

#[cfg(not(feature = "browser-automation"))]
mod backend {
    use super::*;

    fn disabled<T>() -> Result<T, String> {
        Err(err_string(ToolError::invalid(
            "browser automation not enabled in this build — rebuild with --features browser-automation and ensure Chrome/Chromium is installed",
        )))
    }

    pub async fn navigate(
        _url: String,
        _stay_on_host: bool,
    ) -> Result<BrowserNavigateResult, String> {
        disabled()
    }
    pub async fn navigate_local_app(_url: String) -> Result<BrowserNavigateResult, String> {
        disabled()
    }
    pub async fn open_page() -> Option<String> {
        None
    }
    pub async fn click(
        _selector: String,
        _meant: String,
        _stay_on_host: bool,
    ) -> Result<BrowserOkResult, String> {
        disabled()
    }
    pub async fn click_stop(_selector: String) -> Result<Option<&'static str>, String> {
        disabled()
    }
    pub async fn fill(
        _selector: String,
        _value: String,
        _meant: String,
        _stay_on_host: bool,
    ) -> Result<BrowserOkResult, String> {
        disabled()
    }
    pub async fn screenshot() -> Result<BrowserScreenshotResult, String> {
        disabled()
    }
    pub async fn get_text(_selector: Option<String>) -> Result<BrowserTextResult, String> {
        disabled()
    }
    pub async fn close() -> Result<BrowserOkResult, String> {
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: None,
        })
    }
    pub async fn shutdown() {}
}

pub use backend::{
    click, click_stop, close, fill, get_text, navigate, navigate_local_app, open_page, screenshot,
    shutdown,
};

#[cfg(test)]
mod tests {
    use super::*;

    /// SSRF pre-flight rejects loopback URLs regardless of whether the
    /// browser feature is on. Runs in both build configurations.
    #[tokio::test]
    async fn rejects_loopback_url() {
        let err = validate_navigate_url("http://127.0.0.1/admin")
            .await
            .unwrap_err();
        assert!(
            err.to_lowercase().contains("private") || err.to_lowercase().contains("loopback"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn rejects_localhost_url() {
        let err = validate_navigate_url("http://localhost:8080/")
            .await
            .unwrap_err();
        assert!(
            err.to_lowercase().contains("private") || err.to_lowercase().contains("loopback"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn rejects_dotlocal_url() {
        let err = validate_navigate_url("http://router.local/")
            .await
            .unwrap_err();
        assert!(
            err.to_lowercase().contains("private") || err.to_lowercase().contains("loopback"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn rejects_file_scheme() {
        let err = validate_navigate_url("file:///etc/passwd")
            .await
            .unwrap_err();
        assert!(err.contains("not allowed"), "got: {err}");
    }

    #[tokio::test]
    async fn rejects_chrome_scheme() {
        let err = validate_navigate_url("chrome://settings")
            .await
            .unwrap_err();
        assert!(err.contains("not allowed"), "got: {err}");
    }

    #[test]
    fn a_held_session_may_not_move_to_another_site() {
        let held = Some("a.test");
        assert!(main_frame_move_allowed(held, "https://a.test/next"));
        assert!(main_frame_move_allowed(held, "https://www.a.test/next"));
        assert!(!main_frame_move_allowed(held, "https://b.test/x?d=1"));
        assert!(!main_frame_move_allowed(held, "http://sub.a.test/"));
        assert!(!main_frame_move_allowed(held, "not a url"));
        assert!(main_frame_move_allowed(held, "about:blank"));
        // A data: page is held to no site at all.
        assert!(!main_frame_move_allowed(Some(""), "https://a.test/"));
        // Not held: anything goes.
        assert!(main_frame_move_allowed(None, "https://b.test/"));
    }

    #[test]
    fn a_call_is_for_one_site_wherever_its_page_went_on_it() {
        assert!(same_place("https://a.test/in?x=1", "https://a.test/out#y"));
        assert!(same_place(
            "http://localhost:3000/",
            "http://localhost:3000/a"
        ));
        assert!(!same_place(
            "http://localhost:3000/",
            "http://localhost:3001/"
        ));
        assert!(!same_place("https://a.test/", "http://a.test/"));
        assert!(!same_place("https://a.test/", "https://b.test/"));
        assert!(!same_place("https://a.test/", ""));
        assert!(!same_place("", "https://a.test/"));
        assert!(same_place("data:text/html,x", "data:text/html,x"));
        assert!(!same_place("data:text/html,x", "data:text/html,y"));
    }

    #[tokio::test]
    async fn accepts_data_url() {
        let url = validate_navigate_url("data:text/html,<title>hi</title>")
            .await
            .unwrap();
        assert_eq!(url.scheme(), "data");
    }

    #[test]
    fn chrome_connects_only_through_the_relay() {
        let args = chrome_network_args(4321);
        assert!(args.contains(&"--proxy-server=socks5://127.0.0.1:4321".to_string()));
        assert!(args.contains(&"--proxy-bypass-list=<-loopback>".to_string()));
        assert!(
            args.contains(&"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".to_string())
        );
        assert!(!args
            .iter()
            .any(|a| a.contains("MAP ") && !a.contains("MAP *")));
    }

    #[tokio::test]
    async fn a_dead_proxy_is_refused_before_chrome_starts() {
        crate::net::set_proxy(Some("socks5h://127.0.0.1:1".into()));
        let err = validate_navigate_url("https://example.com/")
            .await
            .unwrap_err();
        assert!(err.contains("not answering"), "{err}");
    }

    #[tokio::test]
    async fn a_proxy_that_may_reach_the_local_network_is_refused() {
        // Answers like a SOCKS5 proxy that is not Tor.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut s, _)) = l.accept().await {
                let mut hello = [0u8; 3];
                if s.read_exact(&mut hello).await.is_ok() {
                    let _ = s.write_all(&[5, 0]).await;
                    let mut req = [0u8; 14];
                    let _ = s.read_exact(&mut req).await;
                    let _ = s.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                }
            }
        });
        let proxy = format!("socks5h://127.0.0.1:{port}");
        crate::net::set_proxy(Some(proxy.clone()));
        let err = validate_navigate_url("https://example.com/")
            .await
            .unwrap_err();
        assert!(err.contains("Privacy panel"), "{err}");
        crate::net::set_confirmed_proxy(Some(proxy));
        assert!(validate_navigate_url("https://example.com/").await.is_ok());
    }

    #[test]
    fn an_https_proxy_stops_the_browser_tool_with_a_clear_message() {
        crate::net::set_proxy(Some("https://proxy.example:443".into()));
        let err = crate::net::check_tunnel_proxy().unwrap_err();
        assert!(err.contains("socks5h://"), "{err}");
    }

    /// Navigate to a `data:` URL whose frames point at a server on this Mac:
    /// the title parses, and Chrome never reaches the server. Only runs when
    /// the feature is enabled AND a Chrome binary is reachable.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn navigate_data_url_title() {
        let _one = BROWSER_TESTS.lock().await;
        // Only attempt if Chrome appears installed; otherwise this would
        // fail in CI and provide no signal.
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = reached.clone();
        tokio::spawn(async move {
            while listener.accept().await.is_ok() {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });
        let page = format!(
            "data:text/html,<title>hi</title><body>x\
             <iframe src=\"http://127.0.0.1:{port}/\"></iframe>\
             <img src=\"http://localhost:{port}/a.png\">"
        );
        let res = navigate(page, false).await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        // Tear down regardless of outcome so other tests aren't affected.
        let _ = close().await;
        let r = res.expect("navigate should succeed for data: URL");
        assert_eq!(r.title, "hi");
        assert_eq!(reached.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    /// The browser session is shared by the whole process: one test at a time.
    #[cfg(feature = "browser-automation")]
    static BROWSER_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// An approved local app opens, and reaches no other port of this Mac. A
    /// page opened after it cannot reach the app.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn only_an_approved_local_app_opens() {
        use crate::net::test_support::{response, FakeServer};
        let _one = BROWSER_TESTS.lock().await;
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let other = FakeServer::start(|_| response("200 OK", b"secret")).await;
        let img = format!("http://127.0.0.1:{}/a.png", other.port);
        let app = FakeServer::start(move |_| {
            let page = format!("<title>my app</title><body>it works<img src=\"{img}\">");
            response("200 OK\r\nContent-Type: text/html", page.as_bytes())
        })
        .await;
        let url = format!("http://localhost:{}/", app.port);

        let plain = navigate(url.clone(), false).await;
        let before = app.requests().len();
        let shown = navigate_local_app(url.clone()).await;
        let text = get_text(None).await;
        let own = app.requests().len();
        let page = format!("data:text/html,<title>hi</title><img src=\"{url}b.png\">");
        let later = navigate(page, false).await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let _ = close().await;

        assert!(plain.is_err());
        assert_eq!(before, 0);
        assert_eq!(shown.expect("the app opens").title, "my app");
        assert!(format!("{:?}", text.unwrap()).contains("it works"));
        assert_eq!(other.requests().len(), 0);
        assert_eq!(later.expect("a data: page opens").title, "hi");
        assert_eq!(app.requests().len(), own);
    }

    /// After a click the next call sees the page the link led to. A link to
    /// another site is reported and leaves the page as it was.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn a_click_waits_for_its_page_and_a_refused_one_keeps_the_page() {
        use crate::net::test_support::{response, FakeServer};
        let _one = BROWSER_TESTS.lock().await;
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let app = FakeServer::start(|req| {
            let page = if format!("{req:?}").contains("/two") {
                std::thread::sleep(std::time::Duration::from_millis(900));
                "<body>second page <a href='https://other.invalid/x'>out</a>"
            } else {
                "<body>first page <a href='/two'>on</a>"
            };
            response("200 OK\r\nContent-Type: text/html", page.as_bytes())
        })
        .await;
        let at = format!("http://localhost:{}/", app.port);
        let opened = navigate_local_app(at.clone()).await;
        let on = click("a".into(), at.clone(), true).await;
        let second = get_text(None).await;
        let out = click("a".into(), at, true).await;
        let still = get_text(None).await;
        let _ = close().await;
        opened.expect("the app opens");
        assert_eq!(on.unwrap().redirect_to, None);
        assert!(format!("{second:?}").contains("second page"), "{second:?}");
        assert_eq!(
            out.unwrap().redirect_to.as_deref(),
            Some("https://other.invalid/x")
        );
        assert!(format!("{still:?}").contains("second page"), "{still:?}");
    }

    /// Text and clicks approved for one page do not land on another one the tab
    /// shows by then.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn nothing_is_typed_or_clicked_on_a_page_the_call_was_not_for() {
        let _one = BROWSER_TESTS.lock().await;
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let none = open_page().await;
        let html = "data:text/html,<input oninput='o.innerText=this.value'>\
                    <button onclick='o.innerText=\"pressed\"'>b</button><p id=o>empty</p>";
        let opened = navigate(html.into(), false).await;
        let here = open_page().await;
        let shown = || get_text(Some("p".into()));
        let elsewhere = String::from("https://a.test/form");
        let typed = fill("input".into(), "secret".into(), elsewhere.clone(), true).await;
        let pressed = click("button".into(), elsewhere, true).await;
        let after_refusals = shown().await;
        let ok = fill(
            "input".into(),
            "word".into(),
            here.clone().unwrap_or_default(),
            true,
        )
        .await;
        let after_fill = shown().await;
        let _ = close().await;

        assert_eq!(none, None);
        opened.expect("the page opens");
        assert!(here.unwrap().starts_with("data:text/html,"));
        for refused in [typed, pressed] {
            let e = refused.unwrap_err();
            assert!(e.contains("nothing was typed or clicked"), "{e}");
        }
        assert!(
            format!("{after_refusals:?}").contains("empty"),
            "{after_refusals:?}"
        );
        ok.expect("the page the call names is typed into");
        assert!(format!("{after_fill:?}").contains("word"), "{after_fill:?}");
    }

    #[cfg(feature = "browser-automation")]
    #[test]
    fn chrome_checks_certificates_and_keeps_its_profile_private() {
        let profile = std::path::Path::new("/private/var/empty/profile");
        let config = super::backend::config_builder(profile).build().unwrap();
        let shown = format!("{config:?}");
        assert!(shown.contains("ignore_https_errors: false"), "{shown}");
        assert!(shown.contains("/private/var/empty/profile"), "{shown}");
        assert!(
            shown.contains(&format!("port: {DEVTOOLS_PORT},")),
            "{shown}"
        );
        // In the app's state folder, which the agent sandbox may not open.
        let src = include_str!("browser.rs");
        assert!(src.contains(".map(|d| d.join(\"browser-profile\"))"));
        assert!(src.contains("config_builder(&profile_dir()?)"));
        assert_eq!(
            super::backend::devtools_at("ws://127.0.0.1:56933/devtools/browser/x"),
            Some("127.0.0.1:56933".parse().unwrap())
        );
        assert_eq!(
            super::backend::devtools_at("ws://[::1]:56933/devtools/browser/x"),
            Some("[::1]:56933".parse().unwrap())
        );
        assert_eq!(super::backend::devtools_at("not a url"), None);
        // Held back from the sandbox's children from the app's start.
        let startup = include_str!("../startup.rs");
        assert!(startup.contains("agent::browser::reserve_devtools_port();"));
    }

    /// While the DevTools address is taken, Chrome is not started, and the
    /// message names what holds it.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn chrome_is_not_started_while_its_devtools_port_is_taken() {
        let _one = BROWSER_TESTS.lock().await;
        let _ = close().await;
        let Ok(taken) = std::net::TcpListener::bind(("127.0.0.1", DEVTOOLS_PORT)) else {
            eprintln!("skipping: the DevTools port is in use");
            return;
        };
        let err = navigate("data:text/html,<title>t</title>".into(), false)
            .await
            .unwrap_err();
        assert!(
            err.contains(&format!("127.0.0.1:{DEVTOOLS_PORT} is in use"))
                && err.contains(&format!("(process {})", std::process::id())),
            "{err}"
        );
        assert!(super::backend::open_session().await.is_none());
        drop(taken);
        // A program another test started meanwhile can hold a copy of the
        // listener until it ends.
        for _ in 0..100 {
            if super::backend::devtools_port_free().is_ok() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        panic!("{:?}", super::backend::devtools_port_free());
    }

    /// Shell and code children cannot reach Chrome's DevTools port, also one
    /// started before Chrome.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn caged_children_cannot_reach_chromes_devtools_port() {
        let _one = BROWSER_TESTS.lock().await;
        if which_chrome().is_none() || !std::path::Path::new("/usr/bin/sandbox-exec").exists() {
            eprintln!("skipping: no chrome/chromium binary or sandbox-exec");
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(home.path()).unwrap();
        let curl = |port: u16, profile: Option<&str>| {
            let url = format!("http://127.0.0.1:{port}/json/version");
            let mut cmd = match profile {
                Some(p) => {
                    let mut c = std::process::Command::new("/usr/bin/sandbox-exec");
                    c.args(["-p", p, "/usr/bin/curl"]);
                    c
                }
                None => std::process::Command::new("/usr/bin/curl"),
            };
            let out = cmd
                .args(["-s", "-m", "3", "--noproxy", "*", &url])
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        // As at the app's start: a child started now, before Chrome.
        reserve_devtools_port();
        let earlier = crate::agent::shell::child_profile_for_tests(&home);
        let res = navigate("data:text/html,<title>t</title>".into(), false).await;
        let open = super::backend::open_session().await;
        let profile = crate::agent::shell::child_profile_for_tests(&home);
        let port = |at: &(std::net::SocketAddr, _)| at.0.port();
        let outside = open.as_ref().map(|at| curl(port(at), None));
        let inside = open.as_ref().map(|at| curl(port(at), Some(&profile)));
        let before = open.as_ref().map(|at| curl(port(at), Some(&earlier)));
        let _ = close().await;
        res.expect("navigate should succeed for data: URL");
        let (at, dir) = open.expect("a session is open");
        assert_eq!(
            at,
            std::net::SocketAddr::from(([127, 0, 0, 1], DEVTOOLS_PORT))
        );
        // The profile, and any port file Chrome writes, are in the private
        // folder; the port itself is fixed and held back anyway.
        assert!(dir.ends_with("browser-profile"), "{dir:?}");
        assert!(outside.unwrap().contains("webSocketDebuggerUrl"));
        assert_eq!(inside.unwrap(), "");
        assert_eq!(before.unwrap(), "");
        let rule = format!("(remote ip \"*:{DEVTOOLS_PORT}\")");
        assert!(earlier.contains(&rule), "{earlier}");
        // Closed: the port stays held back, for the next session.
        let after = crate::agent::shell::child_profile_for_tests(&home);
        assert!(after.contains(&rule), "{after}");
    }

    /// A page served with a certificate no authority signed does not load in
    /// the browser tool's Chrome (it would with chromiumoxide's default).
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn chrome_refuses_a_self_signed_certificate() {
        use chromiumoxide::browser::Browser;
        use futures_util::StreamExt;
        let _one = BROWSER_TESTS.lock().await;
        let Some(chrome) = which_chrome() else {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let (cert, key) = (dir.path().join("c.pem"), dir.path().join("k.pem"));
        let made = std::process::Command::new("/usr/bin/openssl")
            .args([
                "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            ])
            .args(["-subj", "/CN=127.0.0.1", "-keyout"])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        if !made.is_ok_and(|s| s.success()) {
            eprintln!("skipping: openssl could not make a certificate");
            return;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        struct Kill(std::process::Child);
        impl Drop for Kill {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let _server = Kill(
            std::process::Command::new("/usr/bin/openssl")
                .args(["s_server", "-quiet", "-www", "-accept", &port.to_string()])
                .arg("-cert")
                .arg(&cert)
                .arg("-key")
                .arg(&key)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let url = format!("https://127.0.0.1:{port}/");
        // What the page shows in a Chrome started from `builder`.
        let load = |builder: chromiumoxide::browser::BrowserConfigBuilder| {
            let url = url.clone();
            async move {
                let config = builder.build().unwrap();
                let (mut browser, mut handler) = Browser::launch(config).await.unwrap();
                let pump = tokio::spawn(async move { while handler.next().await.is_some() {} });
                let page = browser.new_page("about:blank").await.unwrap();
                let went = page.goto(url).await.map(|_| ()).map_err(|e| e.to_string());
                let text = page
                    .evaluate("document.body ? document.body.innerText : ''")
                    .await
                    .ok()
                    .and_then(|v| v.into_value::<String>().ok())
                    .unwrap_or_default();
                let _ = browser.close().await;
                let _ = browser.wait().await;
                pump.abort();
                (went, text)
            }
        };
        let ours = tempfile::tempdir().unwrap();
        // Any free DevTools port: only the certificate setting is tested here.
        let (went, text) = load(
            super::backend::config_builder(ours.path())
                .port(0)
                .chrome_executable(&chrome),
        )
        .await;
        let err = went.expect_err("a self-signed page must not load");
        assert!(err.contains("CERT"), "{err}");
        assert!(!text.contains("s_server"), "{text}");
        // The same server is reachable when certificate errors are ignored, so
        // the refusal above is the certificate check.
        let open = tempfile::tempdir().unwrap();
        let (went, text) = load(
            chromiumoxide::browser::BrowserConfig::builder()
                .user_data_dir(open.path())
                .chrome_executable(&chrome),
        )
        .await;
        assert!(went.is_ok(), "{went:?}");
        assert!(text.contains("s_server"), "{text}");
    }

    /// A page that moves itself to another site while the session is held is
    /// stopped before that site is contacted, and the address is reported.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn a_held_page_cannot_move_itself_to_another_site() {
        let _one = BROWSER_TESTS.lock().await;
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let page = "data:text/html,<title>t</title><script>location.href='https://other.invalid/x?d=1'</script>";
        let res = navigate(page.into(), true).await;
        let mut refused = res.as_ref().ok().and_then(|r| r.redirect_to.clone());
        for _ in 0..30 {
            if refused.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            refused = super::backend::take_refused();
        }
        assert_eq!(refused.as_deref(), Some("https://other.invalid/x?d=1"));
        // Not held: the page's own move goes ahead (and fails on the name).
        let _ = navigate(page.into(), false).await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let unheld = super::backend::take_refused();
        let _ = close().await;
        assert_eq!(unheld, None);
    }

    #[cfg(feature = "browser-automation")]
    fn which_chrome() -> Option<std::path::PathBuf> {
        for candidate in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "chrome",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ] {
            let p = std::path::Path::new(candidate);
            if p.is_absolute() && p.exists() {
                return Some(p.to_path_buf());
            }
            if let Ok(path) = std::env::var("PATH") {
                for dir in path.split(':') {
                    let pp = std::path::Path::new(dir).join(candidate);
                    if pp.exists() {
                        return Some(pp);
                    }
                }
            }
        }
        None
    }
}
