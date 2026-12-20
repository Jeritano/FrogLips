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
//! - The address of the open page is checked again before and after every
//!   action, because a page can navigate on its own or after a click.
//! - With a proxy set, Chrome is started to use it for everything, including
//!   name lookups. A proxy Chrome cannot use stops the launch.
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
}

#[derive(Serialize, Debug)]
pub struct BrowserOkResult {
    pub ok: bool,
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

/// Check a URL the agent wants to open, with the rules of `web_fetch`. Returns
/// the parsed URL and, for http(s), the checked way to reach it, which the
/// caller pins Chrome to. `data:` URLs carry their content and reach nothing.
#[allow(dead_code)] // tests + enabled-backend reach this; disabled-backend doesn't.
pub async fn validate_navigate_url(
    url_str: &str,
) -> Result<(url::Url, Option<crate::net::Route>), String> {
    let url = url::Url::parse(url_str)
        .map_err(|e| err_string(ToolError::invalid(format!("bad url: {e}"))))?;
    let route = match url.scheme() {
        "http" | "https" => {
            Some(super::web::route_public(&url, &super::web::web_port_allowed).await?)
        }
        "data" => None,
        other => {
            return Err(err_string(ToolError::invalid(format!(
                "scheme '{other}' not allowed (use http/https/data:)"
            ))));
        }
    };
    Ok((url, route))
}

/// Chrome flags that fix how names are resolved and which way traffic leaves.
/// `pin` is the page's host and its checked address when looked up here.
#[allow(dead_code)]
fn chrome_network_args(
    pin: Option<(&str, std::net::IpAddr)>,
    proxy: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut rules = Vec::new();
    if let Some((host, ip)) = pin {
        rules.push(match ip {
            std::net::IpAddr::V4(a) => format!("MAP {host} {a}"),
            std::net::IpAddr::V6(a) => format!("MAP {host} [{a}]"),
        });
    }
    // WebRTC could otherwise connect around the proxy and reveal the address.
    let mut args = vec!["--force-webrtc-ip-handling-policy=disable_non_proxied_udp".to_string()];
    if let Some(proxy) = proxy {
        let refuse = |why: &str| {
            err_string(ToolError::invalid(format!(
                "the browser tool cannot use the proxy from the Privacy panel: {why}"
            )))
        };
        let url = url::Url::parse(proxy).map_err(|_| refuse("its address is not valid"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(refuse("Chrome does not support a proxy with a password"));
        }
        let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
            return Err(refuse("its address is not valid"));
        };
        let scheme = match url.scheme() {
            // Chrome always lets a SOCKS5 proxy look names up.
            "socks5h" | "socks5" => "socks5",
            other => other,
        };
        args.push(format!("--proxy-server={scheme}://{host}:{port}"));
        // Chrome sends loopback addresses directly unless told otherwise.
        args.push("--proxy-bypass-list=<-loopback>".to_string());
        // Nothing but the proxy itself may be looked up on this Mac.
        rules.push("MAP * ~NOTFOUND".to_string());
        rules.push(format!("EXCLUDE {host}"));
    }
    if !rules.is_empty() {
        args.push(format!("--host-resolver-rules={}", rules.join(", ")));
    }
    Ok(args)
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
        /// How this Chrome was started. Name pins and the proxy are launch
        /// flags, so another host or another proxy needs a new Chrome.
        launched: Launch,
    }

    /// The network setup Chrome is started with.
    #[derive(Clone, PartialEq, Eq)]
    struct Launch {
        /// The page host and its checked address, when looked up here.
        pin: Option<(String, std::net::IpAddr)>,
        proxy: Option<String>,
    }

    static SESSION: Lazy<Mutex<Option<Session>>> = Lazy::new(|| Mutex::new(None));

    async fn close_session(session: &mut Session) {
        let _ = session.browser.close().await;
        let _ = session.browser.wait().await;
        session.handler.abort();
    }

    /// Lock the session, starting Chrome again unless it already runs with
    /// `want`. `None` (a `data:` URL) takes whatever runs, or starts one with
    /// the current proxy.
    async fn ensure_session_for(
        want: Option<Launch>,
    ) -> Result<tokio::sync::MutexGuard<'static, Option<Session>>, String> {
        let mut guard = SESSION.lock().await;
        let reuse = match (guard.as_ref(), &want) {
            (Some(s), Some(w)) => s.launched == *w,
            (Some(s), None) => s.launched.proxy == crate::net::proxy_url(),
            (None, _) => false,
        };
        if !reuse {
            if let Some(mut old) = guard.take() {
                close_session(&mut old).await;
            }
            let launched = want.unwrap_or(Launch {
                pin: None,
                proxy: crate::net::proxy_url(),
            });
            let pin = launched.pin.as_ref().map(|(h, ip)| (h.as_str(), *ip));
            let mut builder = BrowserConfig::builder().request_timeout(Duration::from_secs(30));
            for arg in chrome_network_args(pin, launched.proxy.as_deref())? {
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
            *guard = Some(Session {
                browser,
                page,
                handler: task,
                launched,
            });
        }
        Ok(guard)
    }

    /// Error unless the open page is one the agent may see: an allowed web
    /// address, a `data:` page or a blank one. A page that is not is left.
    async fn check_page(session: &Session) -> Result<(), String> {
        let current = session.page.url().await.ok().flatten().unwrap_or_default();
        let allowed = match current.as_str() {
            "" | "about:blank" => Ok(()),
            u if u.starts_with("data:") => Ok(()),
            u => validate_navigate_url(u).await.map(|_| ()),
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

    pub async fn navigate(url_str: String) -> Result<BrowserNavigateResult, String> {
        let (url, route) = validate_navigate_url(&url_str).await?;
        // Chrome takes one address per pinned name; every address passed.
        let want = route.map(|r| Launch {
            pin: r
                .addrs()
                .first()
                .zip(url.host_str())
                .map(|(a, h)| (h.to_string(), a.ip())),
            proxy: r.proxy().map(str::to_string),
        });
        let mut guard = ensure_session_for(want).await?;
        let session = guard.as_mut().expect("session present after ensure");
        let resp = session
            .page
            .goto(url.as_str())
            .await
            .map_err(|e| err_string(ToolError::io(format!("navigate: {e}"))))?;
        let _ = resp
            .wait_for_navigation()
            .await
            .map_err(|e| err_string(ToolError::io(format!("wait nav: {e}"))))?;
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
        })
    }

    async fn find(page: &Page, selector: &str) -> Result<chromiumoxide::element::Element, String> {
        page.find_element(selector.to_string()).await.map_err(|e| {
            err_string(ToolError::invalid(format!(
                "selector '{selector}' not found: {e}"
            )))
        })
    }

    pub async fn click(selector: String) -> Result<BrowserOkResult, String> {
        on_page(|page| {
            Box::pin(async move {
                find(page, &selector)
                    .await?
                    .click()
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("click: {e}"))))?;
                Ok(BrowserOkResult { ok: true })
            })
        })
        .await
    }

    pub async fn fill(selector: String, value: String) -> Result<BrowserOkResult, String> {
        on_page(|page| {
            Box::pin(async move {
                let el = find(page, &selector).await?;
                el.click()
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("focus: {e}"))))?;
                el.type_str(&value)
                    .await
                    .map_err(|e| err_string(ToolError::io(format!("type: {e}"))))?;
                Ok(BrowserOkResult { ok: true })
            })
        })
        .await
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
        Ok(BrowserOkResult { ok: true })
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

    pub async fn navigate(_url: String) -> Result<BrowserNavigateResult, String> {
        disabled()
    }
    pub async fn click(_selector: String) -> Result<BrowserOkResult, String> {
        disabled()
    }
    pub async fn fill(_selector: String, _value: String) -> Result<BrowserOkResult, String> {
        disabled()
    }
    pub async fn screenshot() -> Result<BrowserScreenshotResult, String> {
        disabled()
    }
    pub async fn get_text(_selector: Option<String>) -> Result<BrowserTextResult, String> {
        disabled()
    }
    pub async fn close() -> Result<BrowserOkResult, String> {
        Ok(BrowserOkResult { ok: true })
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

    #[tokio::test]
    async fn accepts_data_url() {
        let (url, route) = validate_navigate_url("data:text/html,<title>hi</title>")
            .await
            .unwrap();
        assert_eq!(url.scheme(), "data");
        // data: URLs have no host → nothing to pin.
        assert!(route.is_none());
    }

    #[test]
    fn chrome_uses_the_proxy_for_everything_or_does_not_start() {
        let args = chrome_network_args(None, Some("socks5h://127.0.0.1:9050")).unwrap();
        assert!(args.contains(&"--proxy-server=socks5://127.0.0.1:9050".to_string()));
        assert!(args.contains(&"--proxy-bypass-list=<-loopback>".to_string()));
        assert!(
            args.contains(&"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".to_string())
        );
        let err = chrome_network_args(None, Some("socks5h://u:p@127.0.0.1:9050")).unwrap_err();
        assert!(err.contains("password") && !err.contains("u:p"), "{err}");

        let ip = "93.184.216.34".parse().unwrap();
        let direct = chrome_network_args(Some(("example.com", ip)), None).unwrap();
        assert!(direct.contains(&"--host-resolver-rules=MAP example.com 93.184.216.34".to_string()));
        assert!(!direct.iter().any(|a| a.starts_with("--proxy-server")));
    }

    #[tokio::test]
    async fn a_proxy_that_may_reach_the_local_network_is_refused() {
        crate::net::set_proxy(Some("socks5h://127.0.0.1:1".into()));
        let err = validate_navigate_url("https://example.com/")
            .await
            .unwrap_err();
        assert!(err.contains("not answering"), "{err}");
    }

    /// Navigate to a `data:` URL and confirm the title parses. Avoids any
    /// real-network dependence. Only runs when the feature is enabled AND a
    /// Chrome binary is reachable — otherwise we skip the network/IO half
    /// and just check the validator path.
    #[cfg(feature = "browser-automation")]
    #[tokio::test]
    async fn navigate_data_url_title() {
        // Only attempt if Chrome appears installed; otherwise this would
        // fail in CI and provide no signal.
        if which_chrome().is_none() {
            eprintln!("skipping: no chrome/chromium binary on PATH");
            return;
        }
        let res = navigate("data:text/html,<title>hi</title><body>x".into()).await;
        // Tear down regardless of outcome so other tests aren't affected.
        let _ = close().await;
        let r = res.expect("navigate should succeed for data: URL");
        assert_eq!(r.title, "hi");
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
