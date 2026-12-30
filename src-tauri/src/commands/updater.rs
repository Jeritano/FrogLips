//! App updates. The check and the download run here rather than through the
//! plugin's webview commands, so both use the proxy from the Privacy panel and
//! there is one path for every update button.

use std::sync::Mutex;

use tauri_plugin_updater::{Update, UpdaterExt};

/// The update found by the last check, which is the one `install` may install.
static FOUND: Mutex<Option<Update>> = Mutex::new(None);

#[derive(serde::Serialize)]
pub struct AppUpdate {
    pub version: String,
}

/// The configured proxy, or an error when it cannot be used: updates never fall
/// back to a direct connection. With none, updates connect directly and ignore
/// any system or environment proxy, like every other client in the app.
fn updater_proxy() -> Result<Option<url::Url>, String> {
    let Some(proxy) = crate::net::proxy_url() else {
        return Ok(None);
    };
    crate::net::validate_proxy_url(&proxy)?;
    url::Url::parse(&proxy)
        .map(Some)
        .map_err(|_| "the proxy URL is not valid".to_string())
}

/// Look for a newer version. `None` means up to date.
#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle) -> Result<Option<AppUpdate>, String> {
    let builder = match updater_proxy()? {
        Some(proxy) => app.updater_builder().proxy(proxy),
        None => app.updater_builder().no_proxy(),
    };
    let found = builder
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let shown = found.as_ref().map(|u| AppUpdate {
        version: u.version.clone(),
    });
    *FOUND.lock().unwrap_or_else(|e| e.into_inner()) = found;
    Ok(shown)
}

/// Download and install the version the user was shown. The plugin verifies its
/// signature before anything is replaced.
#[tauri::command]
pub async fn app_update_install(version: String) -> Result<(), String> {
    let found = FOUND.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut update = found
        .filter(|u| u.version == version)
        .ok_or("check for updates again before installing")?;
    update.proxy = updater_proxy()?;
    update.no_proxy = update.proxy.is_none();
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unusable_proxy_stops_the_update() {
        assert_eq!(updater_proxy(), Ok(None));
        crate::net::set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        assert!(updater_proxy().unwrap().is_some());
        for bad in ["not a url", "http://proxy{1}.corp.example:3128"] {
            crate::net::set_proxy(Some(bad.into()));
            assert!(updater_proxy().is_err(), "{bad}");
        }
    }

    /// The plugin hands its proxy URL to this reqwest version, which must speak
    /// SOCKS and leave the name lookup to the proxy.
    #[tokio::test]
    async fn the_updater_client_lets_the_proxy_look_names_up() {
        // The plugin installs a TLS provider when none is set; do the same here.
        let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();
        let (proxy, asked) = crate::net::test_support::fake_socks().await;
        let client = reqwest013::Client::builder()
            .proxy(reqwest013::Proxy::all(proxy).unwrap())
            .build()
            .unwrap();
        let _ = client
            .get("http://updates.invalid/latest.json")
            .send()
            .await;
        assert_eq!(*asked.lock().unwrap(), ["updates.invalid"]);
    }
}
