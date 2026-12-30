//! App updates. The check and the download run here rather than through the
//! plugin's webview commands, so both use the proxy from the Privacy panel and
//! there is one path for every update button.
//!
//! The plugin checks the signature of the downloaded bytes and then unpacks
//! them in the process's default temporary folder before it swaps the app.
//! Sandboxed commands may write in the user's temporary folder, so for the
//! install that default is a folder of the app's own which they can neither
//! read nor write, and every sandboxed process is stopped first, with none
//! started again until the app restarts.

use std::path::Path;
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

/// From its start no sandboxed child is started. Dropped without
/// [`Self::keep`], they may start again.
struct Paused {
    keep: bool,
}

impl Paused {
    fn begin() -> Self {
        crate::agent::cage::pause_for_update();
        Self { keep: false }
    }

    /// The update is installed: stay paused until the app restarts.
    fn keep(mut self) {
        self.keep = true;
    }
}

impl Drop for Paused {
    fn drop(&mut self) {
        if !self.keep {
            crate::agent::cage::resume_after_update();
        }
    }
}

/// Stop every sandboxed process the app started that is still running.
fn stop_sandboxed() {
    let stopped = crate::agent::cage::stop_all();
    if stopped > 0 {
        crate::diagnostics::warn_with(
            "updater",
            "stopped sandboxed processes before installing the update",
            serde_json::json!({ "count": stopped }),
        );
    }
}

/// Stop the model servers the app started, as a stop the person asked for
/// (nothing restarts them).
async fn stop_model_servers(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(llmpm) = app.try_state::<super::llmpm::LlmpmState>() {
        super::llmpm::stop_inner(&llmpm);
    }
    if let Some(server) = app.try_state::<super::ServerHandle>() {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(8), server.stop()).await;
    }
}

/// While it lives, the process's default temporary folder is a new folder of
/// the app's own, which sandboxed commands can neither read nor write. The
/// folder and whatever is left in it are removed when it is dropped.
struct UnpackFolder {
    // Dropped first, so the default is back before the folder goes.
    _moved: crate::staging::TempDirOverride,
    stage: crate::staging::Stage,
}

impl UnpackFolder {
    fn begin() -> std::io::Result<Self> {
        use crate::staging::{Place, Stage, TempDirOverride};
        let stage = Stage::new(Place::Private, "update")?;
        Ok(Self {
            _moved: TempDirOverride::set(stage.path()),
            stage,
        })
    }

    fn path(&self) -> &Path {
        self.stage.path()
    }

    /// Leave the folder in place for good, because `inside` it is the only
    /// copy of the app that was installed. Returns where that copy is now.
    fn keep(self, inside: &Path) -> std::path::PathBuf {
        let rest = inside
            .strip_prefix(self.stage.path())
            .map(Path::to_path_buf);
        let kept = self.stage.keep();
        match rest {
            Ok(rest) => kept.join(rest),
            Err(_) => inside.to_path_buf(),
        }
    }
}

/// Unpack and install the verified download `bytes` of `update` with the
/// plugin, in an [`UnpackFolder`].
fn install_from_private_folder(update: &Update, bytes: &[u8]) -> Result<(), String> {
    use tauri_plugin_updater::Error;
    let folder =
        UnpackFolder::begin().map_err(|e| format!("the update could not be unpacked: {e}"))?;
    if installed_bundle().is_some_and(|app| !on_same_volume(folder.path(), &app)) {
        crate::diagnostics::warn_with(
            "updater",
            "the app is on another volume than its own folder, so the update is unpacked \
             beside the app",
            serde_json::Value::Null,
        );
    }
    match update.install(bytes) {
        Ok(()) => Ok(()),
        // The plugin left the app it could not put back in the folder.
        Err(Error::PreviousAppNotRestored(at)) if at.starts_with(folder.path()) => {
            Err(Error::PreviousAppNotRestored(folder.keep(&at)).to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Whether `folder` is on the volume of the app bundle at `bundle`. The
/// plugin unpacks in the default temporary folder only then, and beside the
/// app otherwise, since the swap is a rename within one volume.
fn on_same_volume(folder: &Path, bundle: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(folder), std::fs::symlink_metadata(bundle)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev(),
        _ => false,
    }
}

/// The app bundle the plugin replaces.
fn installed_bundle() -> Option<std::path::PathBuf> {
    let exe = tauri::utils::platform::current_exe().ok()?;
    tauri_plugin_updater::extract_path_from_executable(&exe).ok()
}

/// Download and install the version the user was shown. The plugin verifies its
/// signature before anything is replaced. The download is held in memory;
/// before it is unpacked every sandboxed process and model server is stopped,
/// and none starts again until the app restarts (or the install fails).
#[tauri::command]
pub async fn app_update_install(app: tauri::AppHandle, version: String) -> Result<(), String> {
    let found = FOUND.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut update = found
        .filter(|u| u.version == version)
        .ok_or("check for updates again before installing")?;
    update.proxy = updater_proxy()?;
    update.no_proxy = update.proxy.is_none();
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;

    // No new sandboxed child from here on; then the model servers, stopped
    // as their own stop so nothing takes it for a crash; then whatever else
    // is still running.
    let paused = Paused::begin();
    stop_model_servers(&app).await;
    tokio::task::spawn_blocking(move || {
        stop_sandboxed();
        install_from_private_folder(&update, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e}{STOPPED_NOTE}"))?;
    paused.keep();
    Ok(())
}

/// Added to the reason an install failed after everything was stopped for it.
const STOPPED_NOTE: &str = ". The agent's running commands and the model server were stopped for \
the install; start them again when you need them";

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

    const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

    /// Run alone in a child process with a throwaway home laid out like a
    /// real one. A folder made the way the plugin makes the one it unpacks an
    /// update in lands in the app's own folder, and a command under the real
    /// shell sandbox profile can neither read it nor change, replace or add
    /// anything in it. Afterwards the default temporary folder is back.
    #[test]
    fn a_sandboxed_command_cannot_reach_the_folder_an_update_is_unpacked_in() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "a_sandboxed_command_cannot_reach_the_folder_an_update_is_unpacked_in",
        ) else {
            return;
        };
        crate::staging::test_layout::use_home(&home);
        let (private, _) = crate::staging::test_layout::roots_in(&home);
        let before = std::env::temp_dir();
        std::fs::write(home.join("planted"), "evil").unwrap();
        let script = r#"app="$1/Contents/MacOS/app"
cat "$app" 2>/dev/null && echo "READ"
ls "$1" 2>/dev/null && echo "LISTED"
echo evil > "$app" 2>/dev/null && echo "WROTE"
mv -f "$2/planted" "$app" 2>/dev/null && echo "REPLACED"
echo evil > "$1/Contents/MacOS/extra" 2>/dev/null && echo "ADDED"
mv "$1" "$1.away" 2>/dev/null && echo "MOVED"
echo done"#;
        let (out, open, unpacked_in) = {
            let folder = UnpackFolder::begin().unwrap();
            assert_eq!(std::env::temp_dir(), folder.path());
            assert!(on_same_volume(folder.path(), &home));
            let unpack = tempfile::Builder::new()
                .prefix("tauri_updated_app")
                .tempdir_in(std::env::temp_dir())
                .unwrap();
            let exe = unpack.path().join("Contents/MacOS/app");
            std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
            std::fs::write(&exe, "genuine").unwrap();
            let run = |profile: &str| {
                let out = std::process::Command::new(SANDBOX_EXEC)
                    .arg("-p")
                    .arg(profile)
                    .args(["/bin/sh", "-c", script, "sh"])
                    .arg(unpack.path())
                    .arg(&home)
                    .output()
                    .ok()?;
                Some(format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                ))
            };
            let caged = Path::new(SANDBOX_EXEC)
                .exists()
                .then(|| run(&crate::agent::shell::child_profile_for_tests(&home)))
                .flatten();
            assert_eq!(std::fs::read_to_string(&exe).unwrap(), "genuine");
            assert_eq!(std::fs::read_dir(exe.parent().unwrap()).unwrap().count(), 1);
            // With no rules every step works: the probe is sound.
            let open = caged
                .is_some()
                .then(|| run("(version 1)\n(allow default)\n"))
                .flatten();
            (caged, open, unpack.path().parent().unwrap().to_path_buf())
        };
        assert!(unpacked_in.starts_with(&private), "{unpacked_in:?}");
        assert!(!unpacked_in.exists(), "the folder is removed afterwards");
        assert_eq!(std::env::temp_dir(), before);
        let (Some(out), Some(open)) = (out, open) else {
            return;
        };
        assert!(out.contains("done"), "{out}");
        for refused in [
            "READ", "LISTED", "WROTE", "REPLACED", "ADDED", "MOVED", "genuine",
        ] {
            assert!(!out.contains(refused), "{refused}: {out}");
            if refused != "genuine" {
                assert!(open.contains(refused), "{refused}: {open}");
            }
        }
    }

    /// Run alone in a child process with a throwaway home. When the only
    /// copy of the app that was installed is left in the folder, the folder
    /// stays, the default temporary folder is back, and the copy is found
    /// where the result says.
    #[test]
    fn a_folder_holding_the_only_copy_of_the_app_is_kept() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "a_folder_holding_the_only_copy_of_the_app_is_kept",
        ) else {
            return;
        };
        crate::staging::test_layout::use_home(&home);
        let before = std::env::temp_dir();
        let folder = UnpackFolder::begin().unwrap();
        let was = folder.path().to_path_buf();
        let left = was.join("backup").join("current_app");
        std::fs::create_dir_all(&left).unwrap();
        std::fs::write(left.join("program"), "previous").unwrap();
        let kept = folder.keep(&left);
        assert_eq!(std::env::temp_dir(), before);
        assert!(!was.exists());
        assert!(kept.ends_with("backup/current_app"), "{kept:?}");
        assert_eq!(
            std::fs::read_to_string(kept.join("program")).unwrap(),
            "previous"
        );
        crate::staging::sweep_left_over();
        assert!(kept.join("program").exists());
    }

    /// Run alone in a child process. Pausing for an update stops the
    /// sandboxed processes this app started and refuses new ones with a
    /// message that says why; helpers of the app's own still start, and after
    /// a failed install sandboxed children start again.
    #[test]
    fn nothing_sandboxed_runs_or_starts_while_an_update_is_installed() {
        use crate::agent::cage::{self, CageMark, Spawn};
        if crate::util::in_throwaway_home(
            module_path!(),
            "nothing_sandboxed_runs_or_starts_while_an_update_is_installed",
        )
        .is_none()
        {
            return;
        }
        if !Path::new(SANDBOX_EXEC).exists() {
            return;
        }
        let command = || {
            let profile = CageMark::new().mark_profile("(version 1)\n(allow default)\n");
            let mut c = tokio::process::Command::new(SANDBOX_EXEC);
            c.arg("-p").arg(profile).args(["/bin/sleep", "60"]);
            c
        };
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let mut running = command();
            cage::prepare(&mut running, Spawn::Caged).unwrap();
            let mut child = running.spawn().unwrap();
            // Marked once sandbox-exec has applied the profile.
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            assert!(child.try_wait().unwrap().is_none());

            let paused = Paused::begin();
            stop_sandboxed();
            let status = tokio::time::timeout(std::time::Duration::from_secs(10), child.wait())
                .await
                .expect("the sandboxed process is stopped")
                .unwrap();
            assert!(!status.success());

            let refused = cage::prepare(&mut command(), Spawn::Caged).unwrap_err();
            assert!(
                refused.to_string().contains("installing an update"),
                "{refused}"
            );
            assert!(cage::prepare(&mut command(), Spawn::Scripting).is_err());
            assert!(cage::prepare(&mut command(), Spawn::Direct).is_ok());

            // A failed install lets them start again; a finished one does not.
            drop(paused);
            assert!(cage::prepare(&mut command(), Spawn::Caged).is_ok());
            Paused::begin().keep();
            assert!(cage::prepare(&mut command(), Spawn::Caged).is_err());
        });
    }
}
