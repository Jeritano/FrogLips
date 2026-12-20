//! Browser automation tools (CDP via `chromiumoxide`).
//!
//! Gated behind the `browser-automation` Cargo feature. When the feature is
//! off, every entry point returns a polite error so the rest of the build is
//! unaffected.
//!
//! ## Safety model
//!
//! - URLs passed to `browser_navigate` must pass the same SSRF allowlist used
//!   by `agent::web::web_fetch`: no loopback / RFC1918 / link-local / `.local`
//!   / `.internal` hosts, and the hostname must resolve to addresses that all
//!   fall in safe ranges. Closes the obvious "drive the agent to
//!   `http://localhost:1313/admin` and click stuff" hole.
//! - The browser binary is **not** bundled — chromiumoxide spawns whatever
//!   Chrome/Chromium it finds on `PATH`. The tool description surfaces this.
//! - One persistent browser instance per process. The page is treated like a
//!   REPL — agent can navigate, click, fill, screenshot. `browser_close`
//!   drops the instance. The Tauri exit handler also force-closes on app
//!   shutdown via [`shutdown_browser`].
//! - There is no escape hatch. No `skip_safety`, no `--no-sandbox` flag
//!   plumbed in, no localhost override.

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

/// Pre-flight check for a URL the agent wants to navigate to. Re-uses the
/// same allowlist that `web_fetch` enforces. Returns `Ok(())` if the URL is
/// safe to hand off to CDP, otherwise a user-facing error string.
/// Returns the parsed URL plus the validated-safe resolved addresses (empty for
/// `data:` URLs). The caller PINS Chrome's resolver to these addresses so the
/// browser can't re-resolve the host at connect time to an internal address —
/// closing the DNS-rebinding TOCTOU. Without that pin the validation here is
/// best-effort only (validate-time DNS != Chrome's connect-time DNS).
#[allow(dead_code)] // tests + enabled-backend reach this; disabled-backend doesn't.
pub async fn validate_navigate_url(
    url_str: &str,
) -> Result<(url::Url, Vec<std::net::SocketAddr>), String> {
    let url = url::Url::parse(url_str)
        .map_err(|e| err_string(ToolError::invalid(format!("bad url: {e}"))))?;
    // CDP can drive `file://`, `chrome://`, `data:` URLs to bypass network —
    // restrict to http(s) and data: (data: is harmless, useful for tests).
    let addrs = match url.scheme() {
        "http" | "https" => {
            let host = url.host_str().unwrap_or("").to_string();
            if !super::web::is_safe_public_host(&host) {
                return Err(err_string(ToolError::Protected {
                    message: format!(
                        "host '{host}' is private/loopback/link-local — blocked to prevent SSRF"
                    ),
                }));
            }
            let port = url.port_or_known_default().unwrap_or(443);
            // L6: gate the destination port like web_fetch/http_request do —
            // don't let the agent drive Chrome to public-IP service ports
            // (6379/22/…). Standard web ports only for navigation.
            if !super::web::web_port_allowed(port) {
                return Err(err_string(ToolError::Protected {
                    message: format!(
                        "destination port {port} not allowed for navigation (SSRF / port-scan guard)"
                    ),
                }));
            }
            // Resolve and verify every A/AAAA record lands in a safe range.
            super::web::resolve_to_safe_addrs(&host, port).await?
        }
        "data" => {
            // data: URLs carry their payload inline; no network reach.
            Vec::new()
        }
        other => {
            return Err(err_string(ToolError::invalid(format!(
                "scheme '{other}' not allowed (use http/https/data:)"
            ))));
        }
    };
    Ok((url, addrs))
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
        /// The host this session's Chrome was launched pinned to (via
        /// `--host-resolver-rules`), or `None` if launched without a pin (only
        /// reachable for a `data:`-first navigation). When the next navigate
        /// targets a different host we MUST relaunch so Chrome resolves the new
        /// host to OUR validated IP, not whatever it re-resolves at connect time.
        pinned_host: Option<String>,
    }

    static SESSION: Lazy<Mutex<Option<Session>>> = Lazy::new(|| Mutex::new(None));

    /// The site page loads are held to, and the first address refused since
    /// it was last read.
    #[derive(Default)]
    struct SiteHold {
        site: Option<String>,
        refused: Option<String>,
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

    /// With `stay_on_host`, hold the session to the site it is on unless it is
    /// held already, so an action cannot carry the page to another site.
    async fn hold_current_site(page: &Page, stay_on_host: bool) {
        if !stay_on_host || hold().site.is_some() {
            return;
        }
        let here = page.url().await.ok().flatten().unwrap_or_default();
        let site = url::Url::parse(&here)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        hold().site = Some(site);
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
                    let _ = page
                        .execute(ContinueRequestParams::new(ev.request_id.clone()))
                        .await;
                } else {
                    hold().refused.get_or_insert_with(|| ev.request.url.clone());
                    let _ = page
                        .execute(FailRequestParams::new(
                            ev.request_id.clone(),
                            ErrorReason::BlockedByClient,
                        ))
                        .await;
                }
            }
        }))
    }

    async fn close_session(session: &mut Session) {
        let _ = session.browser.close().await;
        let _ = session.browser.wait().await;
        session.handler.abort();
        session.nav_guard.abort();
    }

    /// Lock the session, (re)launching Chrome so it is pinned to `pin` (a
    /// validated `(host, ip)`). Reuses the existing browser only when it was
    /// already launched pinned to the SAME host (or `pin` is `None`, e.g. a
    /// `data:` URL). Relaunching on host change is what makes the resolver pin
    /// effective — `--host-resolver-rules` is a launch-time flag.
    async fn ensure_session_for(
        pin: Option<(&str, std::net::IpAddr)>,
    ) -> Result<tokio::sync::MutexGuard<'static, Option<Session>>, String> {
        let mut guard = SESSION.lock().await;
        let want_host = pin.map(|(h, _)| h.to_string());
        let reuse = match (guard.as_ref(), &want_host) {
            // Existing session already pinned to the requested host → reuse.
            (Some(s), Some(h)) => s.pinned_host.as_deref() == Some(h.as_str()),
            // No host to pin (data: URL) → reuse whatever's there.
            (Some(_), None) => true,
            (None, _) => false,
        };
        if !reuse {
            if let Some(mut old) = guard.take() {
                close_session(&mut old).await;
            }
            let mut builder = BrowserConfig::builder().request_timeout(Duration::from_secs(30));
            if let Some((host, ip)) = pin {
                // Force Chrome to resolve `host` to the exact IP we validated.
                // Closes the DNS-rebind TOCTOU: Chrome can't re-resolve to an
                // internal/metadata address between our check and its connect.
                builder = builder.arg(format!("--host-resolver-rules=MAP {host} {ip}"));
            }
            let config = builder
                .build()
                .map_err(|e| err_string(ToolError::io(format!("browser config: {e}"))))?;
            let (browser, mut handler) = Browser::launch(config).await.map_err(|e| {
                err_string(ToolError::io(format!(
                    "could not launch Chrome (is it installed and on PATH?): {e}"
                )))
            })?;
            let task = tokio::spawn(async move {
                while let Some(ev) = handler.next().await {
                    // Swallow handler errors — they'd otherwise spam the log
                    // and the browser becomes unusable anyway when the
                    // underlying ws goes away.
                    let _ = ev;
                }
            });
            let page = browser
                .new_page("about:blank")
                .await
                .map_err(|e| err_string(ToolError::io(format!("new page: {e}"))))?;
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
                pinned_host: want_host,
            });
        }
        Ok(guard)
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
        let (url, addrs) = validate_navigate_url(&url_str).await?;
        // Build the resolver pin from the FIRST validated address (all of them
        // already passed is_safe_ip in resolve_to_safe_addrs). `data:` URLs have
        // no host/addrs → no pin.
        let host_pin: Option<(String, std::net::IpAddr)> = match (url.host_str(), addrs.first()) {
            (Some(h), Some(a)) if url.scheme() != "data" => Some((h.to_string(), a.ip())),
            _ => None,
        };
        let mut guard =
            ensure_session_for(host_pin.as_ref().map(|(h, ip)| (h.as_str(), *ip))).await?;
        let session = guard.as_mut().expect("session present after ensure");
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
        // Audit A03: the resolver pin only covers the INITIAL host. A redirect
        // (or meta-refresh) to a DIFFERENT host is resolved freely by Chrome and
        // could land on an internal/metadata IP (SSRF). Re-validate the landed
        // URL; if it resolves unsafe, do NOT hand its content back — close the
        // page and fail. (The fetch already happened in-browser, but the
        // attacker never receives the internal response through the tool.)
        // L7: re-validate the FULL landed URL whenever it's http(s) — not only
        // on a host change. The old host-only trigger skipped a same-host
        // redirect to a different (now port-gated) port or an https→http
        // downgrade. This still validates host + port + resolved IPs of the
        // final URL. (Full per-hop interception of Chrome's own redirect chain
        // is a larger CDP change, deferred for this alpha feature.)
        if landed.starts_with("http") {
            if let Err(e) = validate_navigate_url(&landed).await {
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

    pub async fn click(selector: String, stay_on_host: bool) -> Result<BrowserOkResult, String> {
        let mut guard = lock_session().await;
        let session = guard.as_mut().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no browser session — call browser_navigate first",
            ))
        })?;
        let el = session
            .page
            .find_element(selector.clone())
            .await
            .map_err(|e| {
                err_string(ToolError::invalid(format!(
                    "selector '{selector}' not found: {e}"
                )))
            })?;
        hold_current_site(&session.page, stay_on_host).await;
        el.click()
            .await
            .map_err(|e| err_string(ToolError::io(format!("click: {e}"))))?;
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: take_refused(),
        })
    }

    pub async fn fill(
        selector: String,
        value: String,
        stay_on_host: bool,
    ) -> Result<BrowserOkResult, String> {
        let mut guard = lock_session().await;
        let session = guard.as_mut().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no browser session — call browser_navigate first",
            ))
        })?;
        let el = session
            .page
            .find_element(selector.clone())
            .await
            .map_err(|e| {
                err_string(ToolError::invalid(format!(
                    "selector '{selector}' not found: {e}"
                )))
            })?;
        hold_current_site(&session.page, stay_on_host).await;
        el.click()
            .await
            .map_err(|e| err_string(ToolError::io(format!("focus: {e}"))))?;
        el.type_str(&value)
            .await
            .map_err(|e| err_string(ToolError::io(format!("type: {e}"))))?;
        Ok(BrowserOkResult {
            ok: true,
            redirect_to: take_refused(),
        })
    }

    pub async fn screenshot() -> Result<BrowserScreenshotResult, String> {
        let mut guard = lock_session().await;
        let session = guard.as_mut().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no browser session — call browser_navigate first",
            ))
        })?;
        let png = session
            .page
            .screenshot(chromiumoxide::page::ScreenshotParams::default())
            .await
            .map_err(|e| err_string(ToolError::io(format!("screenshot: {e}"))))?;
        use base64::Engine;
        Ok(BrowserScreenshotResult {
            base64: base64::engine::general_purpose::STANDARD.encode(png),
        })
    }

    pub async fn get_text(selector: Option<String>) -> Result<BrowserTextResult, String> {
        let mut guard = lock_session().await;
        let session = guard.as_mut().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no browser session — call browser_navigate first",
            ))
        })?;
        let sel = selector.unwrap_or_else(|| "body".into());
        let el = session.page.find_element(sel.clone()).await.map_err(|e| {
            err_string(ToolError::invalid(format!(
                "selector '{sel}' not found: {e}"
            )))
        })?;
        let text = el
            .inner_text()
            .await
            .map_err(|e| err_string(ToolError::io(format!("inner_text: {e}"))))?
            .unwrap_or_default();
        // Cap the response so a giant page doesn't blow the context. Sec
        // re-review M-NEW-3: a raw byte-index slice panics if MAX lands
        // inside a multi-byte UTF-8 sequence. Walk back to the previous
        // char boundary.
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
    pub async fn click(_selector: String, _stay_on_host: bool) -> Result<BrowserOkResult, String> {
        disabled()
    }
    pub async fn fill(
        _selector: String,
        _value: String,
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

pub use backend::{click, close, fill, get_text, navigate, screenshot, shutdown};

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

    #[tokio::test]
    async fn accepts_data_url() {
        let (url, addrs) = validate_navigate_url("data:text/html,<title>hi</title>")
            .await
            .unwrap();
        assert_eq!(url.scheme(), "data");
        // data: URLs have no host → no addresses to pin.
        assert!(addrs.is_empty());
    }

    /// Navigate to a `data:` URL and confirm the title parses. Avoids any
    /// real-network dependence. Only runs when the feature is enabled AND a
    /// Chrome binary is reachable — otherwise we skip the network/IO half
    /// and just check the validator path.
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
        let res = navigate("data:text/html,<title>hi</title><body>x".into(), false).await;
        // Tear down regardless of outcome so other tests aren't affected.
        let _ = close().await;
        let r = res.expect("navigate should succeed for data: URL");
        assert_eq!(r.title, "hi");
    }

    /// The browser session is shared by the whole process: one test at a time.
    #[cfg(feature = "browser-automation")]
    static BROWSER_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
