//! While the user's proxy choice is unknown, outbound traffic waits. The wait
//! starts at the launch that finds the choice lost and lasts, across launches,
//! until the user saves a choice in the Privacy panel.

use std::path::{Path, PathBuf};

use super::{update_route, with_proxy_state};

/// Why outbound connections wait after the settings file could not be read.
pub const LOST_PROXY_CHOICE: &str = "Froglips could not read its settings file, so it does not \
    know whether you use a proxy. Requests that use the proxy wait until you save your proxy \
    choice in the Privacy panel; those listed there as not covered do not wait";

/// Stop every request through this module that leaves this Mac until
/// [`resume_outbound`]: used when the proxy setting could not be read.
/// Loopback keeps working.
pub fn hold_outbound(reason: &str) {
    update_route(|p| p.held = Some(reason.to_string()));
}

/// End a [`hold_outbound`], after the user saved their proxy choice.
pub fn resume_outbound() {
    update_route(|p| p.held = None);
}

/// Why outbound connections are stopped, if they are.
pub fn outbound_hold() -> Option<String> {
    with_proxy_state(|p| p.held.clone())
}

/// Error while outbound is held. For downloads, and for programs that would
/// keep the unusable hold-time proxy after the hold ends.
pub fn check_not_held() -> Result<(), String> {
    match outbound_hold() {
        Some(reason) => Err(reason),
        None => Ok(()),
    }
}

/// The file beside the settings file that keeps a hold across launches.
fn pending_marker(settings: &Path) -> PathBuf {
    settings.with_file_name("proxy-choice-pending")
}

/// At startup: hold outbound when the proxy choice may have been lost, and on
/// every later launch until [`end_proxy_choice_hold`]. `settings` is the
/// settings file, `quarantine` where an unreadable one is moved aside, `saved`
/// the settings text read before loading (`None` when there is no file), and
/// `loaded` the proxy the loaded settings carry. True when holding.
pub fn hold_if_proxy_choice_lost(
    settings: &Path,
    quarantine: &Path,
    saved: Option<std::io::Result<String>>,
    loaded: Option<&str>,
) -> bool {
    let marker = pending_marker(settings);
    let lost = marker.exists()
        || match saved {
            // Set aside as unreadable by an earlier launch and never replaced.
            None if quarantine.exists() => {
                proxy_choice_lost(Some(std::fs::read_to_string(quarantine)), loaded)
            }
            saved => proxy_choice_lost(saved, loaded),
        };
    if !lost {
        return false;
    }
    hold_outbound(LOST_PROXY_CHOICE);
    if let Err(e) = std::fs::write(&marker, "saved proxy choice pending\n") {
        tracing::warn!(
            target: "diagnostics",
            "could not record the pending proxy choice at {}: {e}",
            marker.display()
        );
    }
    true
}

/// End the hold after the user saved their proxy choice. Errors only when
/// the next launch would hold again because the record could not be removed.
pub fn end_proxy_choice_hold(settings: Option<&Path>) -> Result<(), String> {
    resume_outbound();
    let Some(marker) = settings.map(pending_marker) else {
        return Ok(());
    };
    match std::fs::remove_file(&marker) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!(
            "your choice is in use now, but Froglips could not record it ({e}), so it asks \
             again at the next launch"
        )),
        _ => Ok(()),
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;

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

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir() -> Dir {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("froglips-hold-test-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    /// One launch: read the file like startup does, then decide.
    fn launch(settings: &Path, quarantine: &Path) -> bool {
        resume_outbound();
        let saved = settings.exists().then(|| std::fs::read_to_string(settings));
        // Loading moves a file it cannot parse aside, as settings::load does.
        if let Some(Ok(text)) = &saved {
            if serde_json::from_str::<crate::settings::Settings>(text).is_err() {
                std::fs::rename(settings, quarantine).unwrap();
            }
        }
        hold_if_proxy_choice_lost(settings, quarantine, saved, None)
    }

    #[test]
    fn a_lost_proxy_choice_holds_on_every_launch_until_the_user_saves_one() {
        let dir = temp_dir();
        let settings = dir.0.join("settings.json");
        let quarantine = dir.0.join("settings.json.corrupt");
        std::fs::write(&settings, r#"{"web_proxy":"socks5h://127.0.0.1:9050","#).unwrap();
        assert!(launch(&settings, &quarantine));
        assert!(check_not_held().is_err());
        // The file was moved aside, so the next launch finds none.
        assert!(!settings.exists());
        assert!(launch(&settings, &quarantine));
        // A save during the hold, such as the setup wizard, writes settings
        // without the proxy. That is still no choice.
        std::fs::write(&settings, r#"{"setup_complete":true}"#).unwrap();
        assert!(launch(&settings, &quarantine));
        // The user's choice in the Privacy panel ends it for good.
        end_proxy_choice_hold(Some(&settings)).unwrap();
        assert_eq!(check_not_held(), Ok(()));
        assert!(!launch(&settings, &quarantine));
    }

    #[test]
    fn readable_settings_never_hold() {
        let dir = temp_dir();
        let settings = dir.0.join("settings.json");
        let quarantine = dir.0.join("settings.json.corrupt");
        // First run, then a normal file with and without a proxy.
        assert!(!launch(&settings, &quarantine));
        std::fs::write(&settings, r#"{"web_proxy":"socks5h://127.0.0.1:9050"}"#).unwrap();
        assert!(!launch(&settings, &quarantine));
        std::fs::write(&settings, "{}").unwrap();
        assert!(!launch(&settings, &quarantine));
        // A file set aside that plainly had no proxy loses nothing.
        std::fs::remove_file(&settings).unwrap();
        std::fs::write(&quarantine, r#"{"theme":7}"#).unwrap();
        assert!(!launch(&settings, &quarantine));
        assert!(!pending_marker(&settings).exists());
    }
}
