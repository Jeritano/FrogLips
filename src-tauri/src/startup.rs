//! What the app does once when it starts: puts the saved settings in force,
//! starts the configured MCP servers, places the main window, watches over the
//! model server, and sets up the shortcut and the menu bar icon.

use std::sync::Arc;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::backend_process::{restart_backoff_secs, should_attempt_restart, WatchOutcome};
use crate::{
    abliterate, agent, backend_process, commands, custom_backend, diagnostics, gguf, health,
    is_shutting_down, maintenance, mcp, messaging, net, quick_prompt, settings, show_main_window,
    shutdown_signal, staging, workflows, ServerHandle,
};

/// Load the settings and put the ones in force that must be before anything
/// is sent, started or shown.
pub(crate) fn restore_settings() -> settings::Settings {
    // Read before load(), which moves a file it cannot parse aside.
    let settings_file = settings::settings_path_for_diagnostics();
    let saved = settings_file
        .as_ref()
        .filter(|p| p.exists())
        .map(std::fs::read_to_string);
    let persisted = settings::load();
    // The sandbox keeps away from the model servers saved backends name here.
    custom_backend::register_loopback_ports(
        persisted.custom_backends.as_deref().unwrap_or_default(),
    );
    mcp::register_loopback_ports(persisted.mcp_servers.as_deref().unwrap_or_default());
    messaging::register_local_server_ports(&persisted.messaging);
    #[cfg(feature = "browser-automation")]
    agent::browser::reserve_devtools_port();
    // Apply the outbound proxy (if configured) before any HTTP client is built,
    // so every outbound request from this launch goes through it.
    net::set_proxy(persisted.web_proxy.clone());
    net::set_confirmed_proxy(persisted.web_proxy_confirmed.clone());
    // A proxy choice that may have been lost stops outbound traffic on this and
    // later launches until the user saves one, instead of silently going direct.
    let lost = settings_file.as_deref().is_some_and(|file| {
        let quarantine = settings::quarantine_path(file);
        net::hold_if_proxy_choice_lost(file, &quarantine, saved, persisted.web_proxy.as_deref())
    });
    if lost {
        health::set(
            "network",
            health::HealthState::Failed,
            net::LOST_PROXY_CHOICE,
        );
    }
    // The Ollama service an earlier launch started may have another proxy.
    backend_process::ollama_check_at_launch();
    // Folders the person added that sandboxed commands may write to.
    agent::cage_writes::set_granted(persisted.agent_write_folders.as_deref().unwrap_or_default());
    persisted
}

/// Clear away, in the background, what an earlier run of the app left when it
/// crashed: sandboxed processes, and folders with files of its own.
pub(crate) fn sweep_leftovers() {
    std::thread::spawn(agent::cage::stop_orphans_at_start);
    std::thread::spawn(mcp::secret_files::sweep_left_over);
    std::thread::spawn(abliterate::sweep_left_over);
    std::thread::spawn(staging::sweep_left_over);
    std::thread::spawn(agent::system::sweep_captures_at_start);
}

/// Restore the saved workspace folder, if any. When it cannot be opened
/// (deleted, renamed, disk not mounted) it is kept as "unavailable": the agent
/// gets no filesystem reach until it returns or the user picks another one.
/// The path and the error are named so the user can see why.
pub(crate) fn restore_workspace(saved: Option<&str>) {
    let Some(ws) = saved else {
        return;
    };
    match agent::restore_workspace_root(ws) {
        Ok(resolved) => {
            tracing::info!(
                target: "diagnostics",
                "Restored agent workspace root: {}",
                resolved.as_deref().unwrap_or("(none)")
            );
            health::clear("workspace");
        }
        Err(e) => {
            tracing::warn!(
                target: "diagnostics",
                "Persisted workspace root {ws:?} is unavailable: {e} — \
                 agent file access is off until it returns or another \
                 folder is chosen"
            );
            health::set(
                "workspace",
                health::HealthState::Degraded,
                &format!(
                    "workspace folder {ws:?} is unavailable: {e} — agent file access is off \
                     until it returns or another folder is chosen"
                ),
            );
        }
    }
}

/// At most this many MCP servers start at once, so a long list does not have
/// every server race for processes and file handles.
const MCP_AUTOSTART_PARALLEL: usize = 8;

/// Start the enabled MCP servers in the background, each in a task of its own
/// so one that hangs does not hold up the others. A failure is recorded and
/// never keeps the app from starting.
pub(crate) fn start_mcp_servers(configured: Vec<settings::McpServerConfig>) {
    if configured.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let limiter = Arc::new(tokio::sync::Semaphore::new(MCP_AUTOSTART_PARALLEL));
        let starts = configured.into_iter().filter(|c| c.enabled).map(|cfg| {
            let limiter = Arc::clone(&limiter);
            tokio::spawn(async move {
                // Refused only when the semaphore is closed, which it never is.
                let Ok(_permit) = limiter.acquire_owned().await else {
                    return;
                };
                start_mcp_server(cfg).await;
            })
        });
        let _ = futures::future::join_all(starts).await;
    });
}

async fn start_mcp_server(cfg: settings::McpServerConfig) {
    let name = cfg.name.clone();
    // Only a launch the user confirmed in the native dialog starts by itself;
    // settings.json alone (which the webview can write) is not enough.
    if !mcp::autostart_confirmed(&cfg) {
        let note = mcp::autostart_skipped_note(&name);
        diagnostics::warn_with(
            "mcp",
            &note,
            serde_json::json!({ "server": name, "reason": "not confirmed" }),
        );
        health::set("mcp", health::HealthState::Degraded, &note);
        return;
    }
    // Remote: only a credential saved for this URL's origin is attached.
    // Local: saved variable values come from the Keychain for this same launch.
    // Every step of the start has its own time limit.
    if let Err(e) = mcp::autostart(cfg).await {
        let note = format!("auto-start '{name}' failed: {e}");
        diagnostics::warn_with(
            "mcp",
            &note,
            serde_json::json!({ "server": name, "error": e.to_string() }),
        );
        health::set("mcp", health::HealthState::Degraded, &note);
    }
}

/// Cmd+Shift+L, which opens and closes the Quick Prompt window.
fn quick_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyL)
}

pub(crate) fn shortcut_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if shortcut == &quick_shortcut() && event.state() == ShortcutState::Pressed {
                quick_prompt::toggle_window(app);
            }
        })
        .build()
}

/// Everything that needs the running app: the main window, the background
/// loops, the shortcut and the menu bar icon.
pub(crate) fn set_up(
    app: &tauri::App,
    server: ServerHandle,
    window: Option<&settings::WindowGeometry>,
) -> tauri::Result<()> {
    show_main_window_where_it_was(app, window);
    server.set_app(app.handle().clone());
    // Lets background tasks (MCP, documents, agent workers) report
    // `app-diagnostics` events without a handle of their own.
    diagnostics::set_app_handle(app.handle().clone());
    // A workspace folder that comes back on its own is announced like any
    // other change, so no window keeps showing it as gone.
    let handle = app.handle().clone();
    agent::on_workspace_restore(move |status| {
        let _ = handle.emit(commands::agent::WORKSPACE_CHANGED_EVENT, status);
    });
    // Looks every 30 seconds or so for Flow cards that are due, and ends with
    // the app.
    workflows::start_scheduler(app.handle().clone(), shutdown_signal());
    // Keeps the database in bounds as the user's policy says. It never runs
    // VACUUM, which only the user starts.
    maintenance::start_maintenance_scheduler(app.handle().clone(), shutdown_signal());
    maintenance::light_boot_pass();
    sweep_partial_downloads(app);
    tauri::async_runtime::spawn(ServerWatch::new(server).run());
    register_shortcut(app);
    add_tray_icon(app)
}

/// The window is created hidden and shown here with its saved size and place,
/// so it does not jump after the first paint. It is shown whatever was saved.
fn show_main_window_where_it_was(app: &tauri::App, saved: Option<&settings::WindowGeometry>) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    if let Some(g) = saved {
        if g.width > 200.0 && g.height > 200.0 {
            let _ = w.set_size(tauri::PhysicalSize::new(
                g.width.round() as u32,
                g.height.round() as u32,
            ));
        }
        if let (Some(x), Some(y)) = (g.x, g.y) {
            let _ = w.set_position(tauri::PhysicalPosition::new(
                x.round() as i32,
                y.round() as i32,
            ));
        }
    }
    let _ = w.show();
}

/// Remove `*.gguf.part` files of interrupted downloads: none is running in a
/// process that just started.
fn sweep_partial_downloads(app: &tauri::App) {
    let Ok(app_data) = app.path().app_data_dir() else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        let n = gguf::cleanup_orphan_part_files(&app_data);
        if n > 0 {
            diagnostics::info(
                "gguf",
                &format!("startup sweep: removed {n} abandoned .part file(s)"),
            );
        }
    });
}

/// Without the shortcut, the menu bar's "Quick Prompt" still opens the window.
fn register_shortcut(app: &tauri::App) {
    if let Err(e) = app.global_shortcut().register(quick_shortcut()) {
        diagnostics::warn_with(
            "quick-prompt",
            &format!("failed to register Cmd+Shift+L: {e}"),
            serde_json::json!({ "shortcut": "Cmd+Shift+L", "error": e.to_string() }),
        );
    }
}

fn add_tray_icon(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let quick = MenuItem::with_id(app, "quick", "Quick Prompt (⇧⌘L)", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quick, &quit])?;
    let mut tray = TrayIconBuilder::new().menu(&menu);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| match event.id.as_ref() {
        "quit" => app.exit(0),
        "show" => show_main_window(app),
        "quick" => {
            quick_prompt::toggle_window(app);
        }
        _ => {}
    })
    .build(app)?;
    Ok(())
}

/// Watches the model server and starts it again when it dies or stops
/// answering. Ollama runs outside the app, so its state is only shown.
struct ServerWatch {
    server: ServerHandle,
    /// Restarts in a row. Back to 0 once the server is seen healthy, so one
    /// that crashes much later gets the full number again.
    attempts: u32,
    /// The current spell of not answering was reported. Every look finds the
    /// server the same, and one report is enough.
    unresponsive_reported: bool,
}

/// Why the model server is started again.
#[derive(Clone, Copy, PartialEq)]
enum Restart {
    Crashed,
    Unresponsive,
}

impl ServerWatch {
    fn new(server: ServerHandle) -> Self {
        ServerWatch {
            server,
            attempts: 0,
            unresponsive_reported: false,
        }
    }

    async fn run(mut self) {
        while sleep_unless_quitting(Duration::from_secs(2)).await {
            match self.server.poll().await {
                WatchOutcome::Idle => self.idle().await,
                WatchOutcome::StartFailed {
                    model,
                    backend,
                    reason,
                } => self.start_failed(&model, &backend, &reason),
                WatchOutcome::Crashed { model, backend } => {
                    if backend == "mlx" {
                        self.restart(model, backend, Restart::Crashed).await;
                    } else {
                        self.attempts = 0;
                    }
                }
                WatchOutcome::Unresponsive {
                    model,
                    backend,
                    consecutive,
                } => {
                    self.report_unresponsive(&model, &backend, consecutive);
                    if backend == "mlx" {
                        self.restart(model, backend, Restart::Unresponsive).await;
                    }
                }
            }
        }
    }

    /// The server is healthy, was stopped on purpose, or is still loading.
    async fn idle(&mut self) {
        // Still loading after a crash, or failing its probes: keep counting, or
        // a model that always dies or wedges would be restarted forever.
        if !self.server.crash_budget_renews().await {
            return;
        }
        if self.attempts != 0 {
            health::clear("backend");
        }
        self.attempts = 0;
        self.unresponsive_reported = false;
    }

    fn start_failed(&mut self, model: &str, backend: &str, reason: &str) {
        self.attempts = 0;
        self.server.emit_start_failed(model, backend, reason);
        diagnostics::error_with(
            "backend",
            "the model could not be started",
            serde_json::json!({ "model": model, "reason": reason }),
        );
        health::set("backend", health::HealthState::Failed, reason);
    }

    fn report_unresponsive(&mut self, model: &str, backend: &str, consecutive: u32) {
        // Says it once by itself, however often it is called.
        self.server.emit_unresponsive(model, backend);
        if std::mem::replace(&mut self.unresponsive_reported, true) {
            return;
        }
        diagnostics::warn_with(
            "backend",
            "backend unresponsive — liveness probe failed repeatedly",
            serde_json::json!({
                "model": model,
                "backend": backend,
                "consecutive": consecutive,
            }),
        );
        health::set(
            "backend",
            health::HealthState::Degraded,
            &format!(
                "{backend} backend unresponsive (model '{model}') — \
                 {consecutive} consecutive failed liveness probes"
            ),
        );
    }

    /// Start the server again after a wait that grows with each try, or give
    /// up after too many.
    async fn restart(&mut self, model: String, backend: String, why: Restart) {
        if !should_attempt_restart(self.attempts) {
            self.give_up(&model, why);
            return;
        }
        self.attempts += 1;
        self.server.emit_restarting(&model, &backend, self.attempts);
        let backoff = restart_backoff_secs(self.attempts);
        match why {
            Restart::Crashed => diagnostics::warn_with(
                "backend",
                "model server died unexpectedly — auto-restarting",
                serde_json::json!({
                    "model": model,
                    "attempt": self.attempts,
                    "backoff_secs": backoff,
                }),
            ),
            // Stopped first, so only one copy is in memory. A stop on purpose
            // is not taken for a crash at the next look.
            Restart::Unresponsive => self.server.stop().await,
        }
        let request = self.server.latest_request();
        if !sleep_unless_quitting(Duration::from_secs(backoff)).await {
            return;
        }
        // The user started or stopped a model meanwhile.
        if !self.server.is_latest_request(request) {
            return;
        }
        if let Err(e) = self.server.start(model.clone(), backend).await {
            diagnostics::error_with(
                "backend",
                match why {
                    Restart::Crashed => "auto-restart launch failed",
                    Restart::Unresponsive => "auto-restart launch failed (unresponsive)",
                },
                serde_json::json!({ "model": model, "error": e.to_string() }),
            );
        }
    }

    fn give_up(&mut self, model: &str, why: Restart) {
        let attempts = std::mem::take(&mut self.attempts);
        self.server.emit_gave_up(attempts);
        let (log, shown) = match why {
            Restart::Crashed => (
                "model server crashed repeatedly — auto-restart gave up",
                format!("model server '{model}' crashed {attempts} times — auto-restart gave up"),
            ),
            Restart::Unresponsive => (
                "model server unresponsive repeatedly — auto-restart gave up",
                format!(
                    "model server '{model}' unresponsive — auto-restart gave up after \
                     {attempts} attempts"
                ),
            ),
        };
        diagnostics::error_with(
            "backend",
            log,
            serde_json::json!({ "model": model, "attempts": attempts }),
        );
        health::set("backend", health::HealthState::Failed, &shown);
    }
}

/// Wait for `time`; false as soon as the app is quitting. The flag is read
/// before and after, since a wake-up only reaches a task that is waiting.
async fn sleep_unless_quitting(time: Duration) -> bool {
    if is_shutting_down() {
        return false;
    }
    let quitting = shutdown_signal();
    tokio::select! {
        _ = quitting.notified() => return false,
        _ = tokio::time::sleep(time) => {}
    }
    !is_shutting_down()
}
