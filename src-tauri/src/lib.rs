mod abliterate;
mod agent;
mod agent_audit;
mod approval;
mod ask_user;
mod backend_process;
mod claude_skills;
mod commands;
mod crash_log;
mod custom_backend;
mod data_backup;
mod diagnostics;
#[cfg(target_os = "macos")]
mod dictation;
mod download_registry;
mod embedder;
mod fixed;
mod gguf;
mod health;
mod history;
mod listener;
mod logging;
mod maintenance;
mod mcp;
mod memory;
mod messaging;
mod mlx_server;
mod models;
mod native_inference;
mod net;
mod ollama_library;
mod parse_helper;
mod policy;
mod programs;
mod quick_prompt;
mod rag;
mod redact;
mod roundtable;
mod security_manifest;
mod settings;
mod sse_decode;
mod staging;
mod stream_cancel;
mod task_queue;
mod util;
#[cfg(test)]
mod window_access_tests;
mod workflow_skills;
mod workflows;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager,
};
use tokio::sync::Notify;

/// App-lifetime shutdown signal. Background loops (restart-watcher, workflow
/// scheduler, MCP stderr drainers, …) `.notified()` against this so they exit
/// cleanly on `RunEvent::Exit` instead of being abruptly torn down with the
/// runtime — which used to leak file descriptors and occasionally hang on
/// pending awaits during teardown.
static SHUTDOWN: once_cell::sync::Lazy<Arc<Notify>> =
    once_cell::sync::Lazy::new(|| Arc::new(Notify::new()));

/// Sticky shutdown flag. `Notify::notify_waiters` *only* wakes already-parked
/// waiters: a task that arrives at `.notified()` after the signal would block
/// forever. The flag is set BEFORE `notify_waiters()` on exit so any loop that
/// checks it at the top of each iteration (and any `select!` branch racing
/// `notified()`) cooperatively bails even if it missed the wake.
static SHUTDOWN_FLAG: AtomicBool = AtomicBool::new(false);

/// Shared accessor so other modules (workflows, mcp) can subscribe without
/// holding a back-reference to this crate's internals.
pub fn shutdown_signal() -> Arc<Notify> {
    SHUTDOWN.clone()
}

/// True once shutdown has been requested. Background loops should check this
/// at the top of every iteration AND inside `tokio::select!` branches that
/// would otherwise immediately re-park on `.notified()`.
pub fn is_shutting_down() -> bool {
    SHUTDOWN_FLAG.load(Ordering::SeqCst)
}

use backend_process::ServerState;
use commands::{NativeHandle, ServerHandle};

/// Whether closing the window `label` only hides it. The main window is kept
/// while other windows (the hidden quick prompt, detached chats) hold the app
/// open, so the tray and the Dock can bring it back. Alone, it closes and the
/// app quits.
fn close_only_hides(label: &str, open_windows: usize) -> bool {
    label == "main" && open_windows > 1
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The app's generated config, icons and window permissions. Generated once
/// per crate, so tests use it from here too.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

fn ensure_path_for_gui() {
    let home = dirs::home_dir();
    let path = gui_path(&std::env::var("PATH").unwrap_or_default(), home.as_deref());
    std::env::set_var("PATH", path);
    // Inherited by every program the app starts (agent children get their
    // own environment).
    for (k, v) in programs::LIBRARY_CONFIG_ENV {
        std::env::set_var(k, v);
    }
}

/// GUI apps launched from Finder/Dock get a minimal PATH; extend it so agent
/// shells find the usual tools. The system and Homebrew folders go before the
/// home folders this adds. The app's own programs are found by absolute path
/// (`programs.rs`), never through this PATH.
fn gui_path(inherited: &str, home: Option<&std::path::Path>) -> String {
    let mut parts: Vec<String> = inherited
        .split(':')
        .filter(|p| !p.is_empty())
        .map(String::from)
        .collect();
    let mut add = |p: String| {
        if !parts.contains(&p) {
            parts.push(p);
        }
    };
    for p in ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"] {
        add(p.to_string());
    }
    if let Some(home) = home {
        for sub in [".local/bin", ".cargo/bin", ".venvs/mlx/bin"] {
            add(home.join(sub).to_string_lossy().into_owned());
        }
    }
    parts.join(":")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A parser child does its one job and exits here, before any app state.
    parse_helper::run_if_child();

    // Install the process-global panic hook before anything else so panics
    // during startup are captured. Covers all threads, including Tokio workers.
    crash_log::install();
    // One TLS crypto provider for the whole process, before any networking.
    messaging::install_tls_provider();

    // Bring up the persistent rolling log next so every diagnostics emission
    // from here on is durably recorded at ~/.local-llm-app/app.log.
    logging::init();
    tracing::info!(target: "diagnostics", "Froglips backend starting");

    ensure_path_for_gui();

    // Restore persisted workspace root, if any. When the folder cannot be opened
    // (deleted, renamed, disk not mounted) it is kept as "unavailable": the agent
    // gets no filesystem reach until it returns or the user picks another one.
    // Name the path AND the error so the user can see why.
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
    // Sandboxed processes an earlier run of the app left when it crashed.
    std::thread::spawn(agent::cage::stop_orphans_at_start);
    std::thread::spawn(mcp::secret_files::sweep_left_over);
    std::thread::spawn(abliterate::sweep_left_over);
    // Folders the app staged its own files in before an earlier run crashed.
    std::thread::spawn(staging::sweep_left_over);
    std::thread::spawn(agent::system::sweep_captures_at_start);
    if let Some(ws) = persisted.workspace_root.clone() {
        match agent::restore_workspace_root(&ws) {
            Ok(resolved) => {
                tracing::info!(
                    target: "diagnostics",
                    "Restored agent workspace root: {}",
                    resolved.as_deref().unwrap_or("(none)")
                );
                // Recovery: a valid root took — clear any prior degraded state.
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
                        "workspace folder {ws:?} is unavailable: {e} — agent file access is off until it returns or another folder is chosen"
                    ),
                );
            }
        }
    }

    // Auto-start configured MCP servers in the background. Failures are
    // logged but never block app launch — the app must boot even with zero
    // MCP servers configured or every one of them broken.
    let configured_mcp = persisted.mcp_servers.clone().unwrap_or_default();
    if !configured_mcp.is_empty() {
        tauri::async_runtime::spawn(async move {
            // Code review M9: was a sequential `for ... .await`, so a single
            // misconfigured server that blocked in `start_server` (e.g.
            // hung handshake, slow tools/list response) would gate every
            // subsequent server's start. Now: spawn each in its own task
            // and `join_all` so independent servers come up in parallel.
            // Each task is wrapped in a 15-second timeout so a wedged
            // server can't keep its task pinned forever — the autostart
            // pass logs + moves on.
            // Maturity review P1 #36: cap concurrency at 8. With 50+
            // configured servers (rare but possible for power users) the
            // prior code would `tokio::spawn` 50 tasks simultaneously —
            // each holding a 15-second timeout — saturating the runtime's
            // worker pool while every server raced for fs/proc fds.
            // Bounded via a Semaphore so at most 8 spawns are in flight
            // at any time; the remaining tasks queue and pick up workers
            // as earlier ones complete.
            use futures::future::join_all;
            use std::sync::Arc;
            use tokio::sync::Semaphore;
            const MCP_AUTOSTART_PARALLEL: usize = 8;
            let limiter = Arc::new(Semaphore::new(MCP_AUTOSTART_PARALLEL));
            let tasks = configured_mcp
                .into_iter()
                .filter(|c| c.enabled)
                .map(|cfg| {
                    let limiter = Arc::clone(&limiter);
                    tokio::spawn(async move {
                        // permit released on drop at end of task.
                        // acquire_owned only errors if the semaphore is closed;
                        // bail quietly rather than panicking in this detached
                        // task (the work is best-effort and already logs/skips
                        // failures below).
                        let Ok(_permit) = limiter.acquire_owned().await else {
                            return;
                        };
                        let name = cfg.name.clone();
                        // Only a launch the user confirmed in the native
                        // dialog starts by itself; settings.json alone (which
                        // the webview can write) is not enough.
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
                        // Remote: only a credential saved for this URL's origin
                        // is attached. Local: saved variable values come from
                        // the Keychain for this same launch.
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
                    })
                })
                .collect::<Vec<_>>();
            let _ = join_all(tasks).await;
        });
    }

    let server_state: ServerHandle = Arc::new(ServerState::default());
    let native_state: NativeHandle = native_inference::new_shared();

    // Global-shortcut plugin: Cmd+Shift+L toggles the quick-prompt window.
    // The handler closure receives the AppHandle, so we wake the window
    // without needing extra shared state.
    let global_shortcut_plugin = {
        use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};
        let quick_shortcut = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyL);
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, shortcut, event| {
                if shortcut == &quick_shortcut && event.state() == ShortcutState::Pressed {
                    quick_prompt::toggle_window(app);
                }
            })
            .build()
    };

    #[allow(
        clippy::expect_used,
        reason = "without its window there is no app to report the error in"
    )]
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(global_shortcut_plugin)
        .manage(server_state.clone())
        .manage(native_state.clone())
        .manage(commands::llmpm::LlmpmState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if close_only_hides(window.label(), window.app_handle().webview_windows().len()) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // A closed window can't end its own runs; release them here.
            if matches!(event, tauri::WindowEvent::Destroyed) {
                agent::release_window_runs(window.label());
            }
        })
        .setup({
            let state = server_state.clone();
            let win_geom = persisted.window.clone();
            move |app| {
                // Perf review C7 (2026-06-09): the window is created hidden
                // (tauri.conf.json `visible: false`) and geometry is applied
                // HERE, before show — the old JS-side restore ran after first
                // paint, so every cold launch flashed 800×600 at the OS
                // default position then visibly jumped (~150-400ms). Same
                // sanity bounds as the old hook (>200px). Show is
                // unconditional: a missing/invalid geometry just shows the
                // conf default, never a permanently hidden window.
                if let Some(w) = app.get_webview_window("main") {
                    if let Some(g) = win_geom.as_ref() {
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
                state.set_app(app.handle().clone());
                // Make the AppHandle available to the diagnostics bridge so
                // background tasks (MCP, RAG, agent workers) can emit
                // `app-diagnostics` events without threading a handle
                // through every call site.
                diagnostics::set_app_handle(app.handle().clone());
                // A workspace folder that comes back on its own is announced
                // like any other change, so no window keeps showing it as gone.
                {
                    use tauri::Emitter;
                    let handle = app.handle().clone();
                    agent::on_workspace_restore(move |status| {
                        let _ = handle.emit(commands::agent::WORKSPACE_CHANGED_EVENT, status);
                    });
                }

                // App-lifetime workflow scheduler: scans workflows every ~30s
                // and emits `workflow-trigger` for due agent cards. Subscribes
                // to the shared shutdown Notify so it exits cleanly on app
                // exit instead of being torn down mid-sleep.
                workflows::start_scheduler(app.handle().clone(), shutdown_signal());

                // App-lifetime DB/storage maintenance agent (WS4). The scheduler
                // wakes on a long interval and runs the SAFE phases (caps,
                // archive-not-delete, reclaim) per the user's policy; it never
                // VACUUMs (that's the explicit opt-in command only). A light
                // boot pass runs off the first-paint path via spawn_blocking.
                maintenance::start_maintenance_scheduler(
                    app.handle().clone(),
                    shutdown_signal(),
                );
                maintenance::light_boot_pass();

                // Sweep abandoned `*.gguf.part` files left by
                // interrupted GGUF downloads. No download is in flight in a
                // fresh process, so any partial is orphaned. Off the first-
                // paint path.
                if let Ok(app_data) = app.path().app_data_dir() {
                    tauri::async_runtime::spawn_blocking(move || {
                        let n = gguf::cleanup_orphan_part_files(&app_data);
                        if n > 0 {
                            crate::diagnostics::info(
                                "gguf",
                                &format!("startup sweep: removed {n} abandoned .part file(s)"),
                            );
                        }
                    });
                }

                let s = state.clone();
                let shutdown = shutdown_signal();
                tauri::async_runtime::spawn(async move {
                    use backend_process::{
                        restart_backoff_secs, should_attempt_restart, WatchOutcome,
                    };
                    // Consecutive auto-restart attempts for the current crash
                    // run. Reset to 0 whenever the server is seen healthy so a
                    // long-lived server that crashes much later gets a fresh
                    // budget rather than inheriting an exhausted one.
                    let mut attempts: u32 = 0;
                    // Per-episode guard for the "unresponsive → Degraded" warn.
                    // An externally-managed (ollama) backend that wedges stays
                    // Unresponsive on EVERY 2s poll forever (the streak only
                    // resets on recovery/death), and that path neither restarts
                    // nor resets the streak. Without this flag, the un-throttled
                    // `diagnostics::warn_with` would spew a warn log line + an
                    // `app-diagnostics` IPC re-render every 2s indefinitely.
                    // Surface the degraded warn/health at most ONCE per episode;
                    // cleared on the Idle (recovery) arm so it re-arms only after
                    // the backend is seen healthy again.
                    let mut backend_degraded_warned = false;
                    loop {
                        // Sticky flag check first — covers the race where the
                        // exit handler flipped the flag and called
                        // `notify_waiters()` while this task was running
                        // `s.poll().await` (so it was not parked on the
                        // `.notified()` future and missed the wake).
                        if is_shutting_down() {
                            break;
                        }
                        // Race the sleep against the shutdown notify so the
                        // watcher exits promptly on app exit instead of
                        // sleeping for up to its full poll interval.
                        tokio::select! {
                            _ = shutdown.notified() => break,
                            _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {}
                        }
                        if is_shutting_down() {
                            break;
                        }
                        match s.poll().await {
                            WatchOutcome::Idle => {
                                // Still loading after a crash, or failing its
                                // probes: keep counting, or a model that always
                                // dies or wedges would be restarted forever.
                                if !s.crash_budget_renews().await {
                                    continue;
                                }
                                // Server seen healthy (or intentionally stopped):
                                // a fresh crash budget AND clear any degraded /
                                // gave-up health recorded earlier.
                                if attempts != 0 {
                                    health::clear("backend");
                                }
                                attempts = 0;
                                // Recovery re-arms the per-episode degraded warn.
                                backend_degraded_warned = false;
                            }
                            WatchOutcome::StartFailed {
                                model,
                                backend,
                                reason,
                            } => {
                                attempts = 0;
                                s.emit_start_failed(&model, &backend, &reason);
                                diagnostics::error_with(
                                    "backend",
                                    "the model could not be started",
                                    serde_json::json!({ "model": model, "reason": reason }),
                                );
                                health::set("backend", health::HealthState::Failed, &reason);
                            }
                            WatchOutcome::Crashed { model, backend } => {
                                // Ollama is externally managed — never relaunch
                                // it; just surface the dead status.
                                if backend != "mlx" {
                                    attempts = 0;
                                    continue;
                                }
                                if !should_attempt_restart(attempts) {
                                    s.emit_gave_up(attempts);
                                    diagnostics::error_with(
                                        "backend",
                                        "model server crashed repeatedly — auto-restart gave up",
                                        serde_json::json!({
                                            "model": model,
                                            "attempts": attempts,
                                        }),
                                    );
                                    health::set(
                                        "backend",
                                        health::HealthState::Failed,
                                        &format!(
                                            "model server '{model}' crashed {attempts} times — auto-restart gave up"
                                        ),
                                    );
                                    attempts = 0;
                                    continue;
                                }
                                attempts += 1;
                                s.emit_restarting(&model, &backend, attempts);
                                let backoff = restart_backoff_secs(attempts);
                                diagnostics::warn_with(
                                    "backend",
                                    "model server died unexpectedly — auto-restarting",
                                    serde_json::json!({
                                        "model": model,
                                        "attempt": attempts,
                                        "backoff_secs": backoff,
                                    }),
                                );
                                let request = s.latest_request();
                                tokio::select! {
                                    _ = shutdown.notified() => break,
                                    _ = tokio::time::sleep(std::time::Duration::from_secs(backoff)) => {}
                                }
                                if is_shutting_down() {
                                    break;
                                }
                                // The user started or stopped a model meanwhile.
                                if !s.is_latest_request(request) {
                                    continue;
                                }
                                if let Err(e) = s.start(model.clone(), backend.clone()).await {
                                    diagnostics::error_with(
                                        "backend",
                                        "auto-restart launch failed",
                                        serde_json::json!({
                                            "model": model,
                                            "error": e.to_string(),
                                        }),
                                    );
                                }
                            }
                            WatchOutcome::Unresponsive {
                                model,
                                backend,
                                consecutive,
                            } => {
                                // A ready backend stopped answering its liveness
                                // probe. Observationally surface it as degraded;
                                // emit a status the UI can show. `emit_unresponsive`
                                // is internally deduped (last_emitted), so it is
                                // cheap to call every tick. The warn log line +
                                // health::set are NOT deduped, so gate them behind
                                // a per-episode flag — otherwise a wedged ollama
                                // (which never restarts/resets and stays
                                // Unresponsive every 2s poll) would spam the
                                // rolling app.log and the diagnostics IPC channel
                                // indefinitely.
                                s.emit_unresponsive(&model, &backend);
                                if !backend_degraded_warned {
                                    backend_degraded_warned = true;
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
                                // Ollama is externally managed — surface degraded
                                // but NEVER kill it. MLX is ours: route the wedged
                                // server through the SAME restart machinery a crash
                                // uses (stop first, so only one copy is in memory).
                                if backend != "mlx" {
                                    continue;
                                }
                                if !should_attempt_restart(attempts) {
                                    s.emit_gave_up(attempts);
                                    diagnostics::error_with(
                                        "backend",
                                        "model server unresponsive repeatedly — auto-restart gave up",
                                        serde_json::json!({
                                            "model": model,
                                            "attempts": attempts,
                                        }),
                                    );
                                    health::set(
                                        "backend",
                                        health::HealthState::Failed,
                                        &format!(
                                            "model server '{model}' unresponsive — auto-restart gave up after {attempts} attempts"
                                        ),
                                    );
                                    attempts = 0;
                                    continue;
                                }
                                attempts += 1;
                                s.emit_restarting(&model, &backend, attempts);
                                let backoff = restart_backoff_secs(attempts);
                                // Stop the wedged child before relaunch. stop()
                                // sets the intentional-stop flag, so the kill is
                                // not re-classified as a crash by the next poll.
                                s.stop().await;
                                let request = s.latest_request();
                                tokio::select! {
                                    _ = shutdown.notified() => break,
                                    _ = tokio::time::sleep(std::time::Duration::from_secs(backoff)) => {}
                                }
                                if is_shutting_down() {
                                    break;
                                }
                                // The user started or stopped a model meanwhile.
                                if !s.is_latest_request(request) {
                                    continue;
                                }
                                if let Err(e) = s.start(model.clone(), backend.clone()).await {
                                    diagnostics::error_with(
                                        "backend",
                                        "auto-restart launch failed (unresponsive)",
                                        serde_json::json!({
                                            "model": model,
                                            "error": e.to_string(),
                                        }),
                                    );
                                }
                            }
                        }
                    }
                });

                // Register the default Cmd+Shift+L hotkey. Failure is logged
                // but non-fatal — the tray menu "Quick Prompt" entry still
                // opens the window.
                {
                    use tauri_plugin_global_shortcut::{
                        Code, GlobalShortcutExt, Modifiers, Shortcut,
                    };
                    let sc = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyL);
                    if let Err(e) = app.global_shortcut().register(sc) {
                        // P1 #34: structured diagnostic instead of stderr.
                        diagnostics::warn_with(
                            "quick-prompt",
                            &format!("failed to register Cmd+Shift+L: {e}"),
                            serde_json::json!({ "shortcut": "Cmd+Shift+L", "error": e.to_string() }),
                        );
                    }
                }

                let show_i = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
                let quick_i =
                    MenuItem::with_id(app, "quick", "Quick Prompt (⇧⌘L)", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &quick_i, &quit_i])?;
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
        })
        .invoke_handler(tauri::generate_handler![
            commands::server::start_server,
            commands::server::stop_server,
            commands::server::server_status,
            commands::server::mlx_endpoint,
            commands::llmpm::llmpm_available,
            commands::llmpm::llmpm_installed_models,
            commands::llmpm::llmpm_install,
            commands::llmpm::llmpm_serve,
            commands::llmpm::llmpm_stop,
            commands::llmpm::llmpm_serve_status,
            commands::modelscope::modelscope_search,
            commands::modelscope::modelscope_image,
            commands::huggingface::hf_list_models,
            commands::huggingface::hf_count_models,
            commands::huggingface::hf_filter_options,
            commands::huggingface::hf_repo_files,
            commands::updater::app_update_check,
            commands::updater::app_update_install,
            commands::models::list_all_models,
            commands::models::model_metadata,
            commands::models::ollama_fit_window,
            commands::models::pull_ollama_model,
            commands::models::pull_hf_model,
            commands::models::model_download_active,
            commands::models::ollama_search,
            commands::models::stop_download,
            commands::abliterate::abliterate_plan,
            commands::abliterate::abliterate_start,
            commands::abliterate::abliterate_status,
            commands::abliterate::abliterate_stop,
            commands::models::ollama_tags,
            commands::models::delete_ollama_model,
            commands::models::delete_mlx_model,
            commands::misc::open_external,
            commands::misc::request_attention,
            commands::history::list_conversations,
            commands::history::create_conversation,
            commands::history::delete_conversation,
            commands::history::rename_conversation,
            commands::history::list_messages,
            commands::history::add_message,
            commands::history::agent_run_checkpoint,
            commands::history::agent_run_latest_checkpoint,
            commands::history::agent_run_close,
            commands::history::delete_message,
            commands::history::conversation_fork,
            commands::history::conversation_fork_tree,
            commands::history::update_conversation_params,
            commands::history::set_conversation_pinned,
            commands::history::set_conversation_tags,
            commands::history::search_messages,
            commands::history::search_messages_fts,
            commands::history::model_perf_record,
            commands::history::model_perf_summary,
            commands::misc::ram_pressure,
            commands::misc::dictation_start,
            commands::misc::dictation_stop,
            commands::messaging::messaging_set_token,
            commands::messaging::messaging_has_token,
            commands::messaging::messaging_validate,
            commands::messaging::messaging_start,
            commands::messaging::messaging_stop,
            commands::messaging::messaging_status,
            commands::messaging::messaging_send,
            commands::memory::add_memory,
            commands::memory::list_memories,
            commands::memory::delete_memory,
            commands::memory::update_memory_status,
            commands::memory::touch_memory,
            commands::memory::touch_memories,
            commands::memory::search_memories_keyword,
            commands::memory::search_memories_vector,
            commands::memory::find_duplicate_memory,
            commands::memory::memory_invalidate_embedding_cache,
            commands::memory::memory_promote,
            commands::memory::memory_demote,
            commands::memory::memory_set_context,
            commands::agent::agent_read_file,
            commands::agent::agent_list_dir,
            commands::agent::mint_tool_approval,
            commands::agent::agent_run_shell,
            commands::agent::agent_sandbox_status,
            commands::agent::agent_write_folders_list,
            commands::agent::agent_write_folders_add,
            commands::agent::agent_write_folders_remove,
            commands::agent::agent_run_code,
            commands::agent::agent_write_file,
            commands::agent::agent_write_files,
            commands::agent::agent_edit_file,
            commands::agent::agent_file_exists,
            commands::agent::agent_read_files,
            commands::agent::agent_search_files,
            commands::agent::agent_apply_patch,
            commands::agent::agent_classify_shell,
            commands::agent::agent_classify_applescript,
            commands::agent::agent_classify_http,
            commands::agent::agent_full_access_stop,
            commands::agent::agent_shell_reads_only,
            commands::agent::agent_request_cover,
            commands::agent::agent_stop_cover,
            commands::agent::agent_set_workspace,
            commands::agent::agent_get_workspace,
            commands::agent::agent_workspace_status,
            commands::agent::agent_run_begin,
            commands::agent::agent_run_end,
            commands::agent::agent_run_reset,
            commands::misc::open_conversation_window,
            commands::agent::agent_cancel_shell,
            commands::agent::agent_multi_edit,
            commands::agent::agent_git_status,
            commands::agent::agent_git_diff,
            commands::agent::agent_git_log,
            commands::agent::agent_git_show,
            commands::agent::agent_git_branches,
            commands::agent::agent_git_commit,
            commands::agent::agent_web_fetch,
            commands::agent::agent_web_search,
            commands::agent::agent_read_pdf,
            commands::agent::agent_screenshot,
            commands::agent::agent_cu_check_permission,
            commands::agent::agent_cu_screenshot,
            commands::agent::agent_cu_move,
            commands::agent::agent_cu_click,
            commands::agent::agent_cu_drag,
            commands::agent::agent_cu_scroll,
            commands::agent::agent_cu_type,
            commands::agent::agent_cu_key,
            commands::agent::agent_cu_cursor_position,
            commands::agent::agent_cu_input_target,
            commands::agent::agent_cu_point_owners,
            commands::agent::agent_clipboard_get,
            commands::agent::agent_clipboard_set,
            commands::agent::agent_open_app,
            commands::agent::agent_open_result,
            commands::agent::agent_resolve_app,
            commands::agent::agent_show_notification,
            commands::agent::agent_resolve_open_target,
            commands::agent::agent_open_path_in_editor,
            commands::agent::agent_applescript_run,
            commands::agent::agent_http_request,
            commands::agent::agent_call_api,
            commands::agent::agent_find_definition,
            commands::agent::agent_find_references,
            commands::agent::agent_format_code,
            commands::agent::agent_browser_navigate,
            commands::agent::agent_browser_page,
            commands::agent::agent_browser_click,
            commands::agent::agent_browser_fill,
            commands::agent::agent_browser_screenshot,
            commands::agent::agent_browser_get_text,
            commands::agent::agent_browser_close,
            commands::agent::agent_watch_path,
            commands::agent::agent_list_watches,
            commands::agent::agent_poll_watch,
            commands::agent::agent_stop_watch,
            commands::agent::task_create,
            commands::agent::task_status,
            commands::agent::task_list,
            commands::agent::task_cancel,
            // task_prune IPC removed 2026-05-26 SE review — no consumer.
            // Internal prune runs from task_queue::create (AUTO_PRUNE_AFTER_SECS).
            commands::agent::agent_ask_user,
            commands::agent::agent_ask_user_reply,
            commands::agent::agent_ask_user_cancel,
            commands::misc::settings_get,
            commands::misc::settings_set,
            commands::misc::web_proxy_status,
            commands::misc::web_proxy_resume,
            commands::misc::setup_complete_get,
            commands::misc::setup_complete_set,
            commands::server::mlx_probe,
            commands::server::ollama_listener_check,
            commands::server::ollama_status,
            commands::server::ollama_service_status,
            commands::models::native_supported,
            commands::models::native_load_model,
            commands::models::native_unload_model,
            commands::models::native_current_model,
            commands::models::native_chat_stream,
            commands::models::native_cancel,
            commands::models::native_download_gguf,
            commands::models::native_list_gguf_files,
            commands::models::native_delete_gguf,
            commands::mcp::mcp_start_server,
            commands::mcp::mcp_stop_server,
            commands::mcp::mcp_list_servers,
            commands::mcp::mcp_list_tools,
            commands::mcp::mcp_call_tool,
            commands::mcp::mcp_server_stderr,
            commands::mcp::mcp_start_remote_server,
            commands::mcp::mcp_review_tools,
            commands::mcp::mcp_accept_tools,
            commands::mcp::mcp_oauth_connect,
            commands::mcp::mcp_remote_token_status,
            commands::mcp::mcp_remove_server,
            commands::mcp::mcp_registry_search,
            commands::agent::policy_load,
            commands::agent::agent_audit_record,
            commands::agent::agent_audit_list,
            commands::agent::agent_audit_purge,
            commands::agent::agent_audit_stats,
            commands::agent::agent_session_metrics_record,
            commands::agent::agent_dashboard_summary,
            commands::agent::agent_move_path,
            commands::agent::agent_copy_path,
            commands::agent::agent_delete_path,
            commands::agent::agent_make_dir,
            commands::agent::agent_hash_file,
            commands::agent::agent_diff_files,
            commands::agent::agent_list_processes,
            commands::agent::agent_kill_target,
            commands::agent::agent_kill_process,
            commands::agent::agent_list_undo,
            commands::agent::agent_undo_last,
            commands::agent::rag_ingest_folder,
            commands::agent::rag_search,
            commands::agent::rag_list_corpora,
            commands::agent::rag_corpus_stale,
            commands::agent::rag_rebuild_hybrid_index,
            commands::agent::rag_delete_corpus,
            commands::misc::quick_prompt_submit,
            commands::misc::quick_prompt_show_reply,
            commands::misc::quick_prompt_hide,
            commands::misc::custom_chat_stream,
            commands::misc::custom_chat_stream_tools,
            commands::misc::custom_cancel,
            commands::misc::openrouter_list_models,
            commands::misc::openrouter_set_key,
            commands::misc::openrouter_has_key,
            commands::misc::system_info,
            commands::misc::read_crash_log,
            commands::misc::reveal_log_dir,
            commands::misc::rag_open_hit,
            commands::misc::append_diag_log,
            commands::misc::health_snapshot,
            commands::misc::db_recovery_notice,
            commands::misc::db_unavailable_notice,
            commands::misc::export_diagnostics_bundle,
            commands::data::backup_database,
            commands::data::export_data,
            commands::data::import_data,
            commands::workflows::workflow_list,
            commands::workflows::workflow_get,
            commands::workflows::workflow_trigger_taken,
            commands::workflows::workflow_save,
            commands::workflows::workflow_delete,
            commands::workflows::workflow_run_record,
            commands::workflows::workflow_runs_list,
            commands::roundtable::roundtable_run_save,
            commands::roundtable::roundtable_run_list,
            commands::roundtable::roundtable_run_get,
            commands::roundtable::roundtable_run_delete,
            commands::roundtable::roundtable_save_file,
            commands::workflow_skills::workflow_skill_save,
            commands::workflow_skills::workflow_skill_list,
            commands::workflow_skills::workflow_skill_get,
            commands::workflow_skills::workflow_skill_delete,
            commands::workflow_skills::workflow_skill_record_invocation,
            commands::claude_skills::claude_skill_import,
            commands::claude_skills::claude_skill_preview,
            commands::claude_skills::claude_skill_list,
            commands::claude_skills::claude_skill_get,
            commands::claude_skills::claude_skill_set_enabled,
            commands::claude_skills::claude_skill_set_pinned,
            commands::maintenance::db_maintenance_stats,
            commands::maintenance::db_maintenance_run,
            commands::maintenance::db_maintenance_vacuum,
        ])
        .build(app_context())
        .expect("error while building tauri application");

    // kill_on_drop on the child handles teardown; this is belt-and-suspenders
    let cleanup = server_state.clone();
    app.run(move |_app, event| {
        // A click on the Dock icon.
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            show_main_window(_app);
        }
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            // Wake every subscribed background loop (restart watcher, workflow
            // scheduler, MCP stderr drainers) so they exit before teardown
            // proper begins. Flip the sticky flag FIRST so a task that arrives
            // at `.notified()` after this point still bails — `notify_waiters`
            // alone wakes only currently-parked waiters and would otherwise
            // lose the signal for a task that races the exit.
            SHUTDOWN_FLAG.store(true, Ordering::SeqCst);
            SHUTDOWN.notify_waiters();
        }
        if matches!(event, tauri::RunEvent::Exit) {
            // Kill the managed `llmpm serve` child synchronously — managed
            // state is NOT reliably dropped on `app.exit()`, so without this
            // the local inference server orphans, holding its port + GPU/RAM.
            if let Some(llmpm) = _app.try_state::<commands::llmpm::LlmpmState>() {
                commands::llmpm::stop_inner(&llmpm);
            }
            let s = cleanup.clone();
            tauri::async_runtime::block_on(async move {
                // Bound the whole teardown so a wedged child/MCP server can't
                // hang app exit indefinitely.
                let _ = tokio::time::timeout(std::time::Duration::from_secs(8), async move {
                    s.stop().await;
                    mcp::shutdown_all().await;
                    agent::browser::shutdown().await;
                })
                .await;
            });
            agent::fs_watcher::shutdown_all();
            // Every sandboxed process this app started, detached ones too.
            agent::cage::stop_all_at_exit();
            agent::kill_running_children();
        }
    });
}

#[cfg(test)]
mod close_window_tests {
    use super::close_only_hides;

    #[test]
    fn the_main_window_is_hidden_only_while_another_window_holds_the_app_open() {
        assert!(close_only_hides("main", 2));
        assert!(!close_only_hides("main", 1));
        assert!(!close_only_hides("quick", 2));
        assert!(!close_only_hides("conv-7", 3));
    }
}

#[cfg(test)]
mod gui_path_tests {
    #[test]
    fn system_folders_come_before_the_added_home_folders() {
        let home = std::path::Path::new("/Users/u");
        let p = super::gui_path("/usr/bin:/bin:/usr/sbin:/sbin", Some(home));
        let at = |d: &str| p.split(':').position(|x| x == d).unwrap();
        assert!(at("/opt/homebrew/bin") < at("/Users/u/.local/bin"), "{p}");
        assert!(at("/usr/local/bin") < at("/Users/u/.cargo/bin"), "{p}");
        assert!(at("/usr/bin") < at("/Users/u/.venvs/mlx/bin"), "{p}");
        // A PATH the user set keeps its own order.
        let p = super::gui_path("/Users/u/.local/bin:/usr/bin", Some(home));
        assert!(p.starts_with("/Users/u/.local/bin:/usr/bin:"), "{p}");
    }
}

#[cfg(test)]
mod updater_config_tests {
    const TAURI_CONF: &str = include_str!("../tauri.conf.json");

    fn updater() -> serde_json::Value {
        let conf: serde_json::Value = serde_json::from_str(TAURI_CONF).expect("tauri.conf.json");
        conf["plugins"]["updater"].clone()
    }

    /// An update is accepted only when its signature names the announced version.
    #[test]
    fn updater_requires_a_signed_version() {
        let u = updater();
        assert_eq!(u["requireSignedVersion"], serde_json::Value::Bool(true));
        assert_ne!(u["allowDowngrades"], serde_json::Value::Bool(true));
    }

    /// Updates still come over https from the release host with a pinned key.
    #[test]
    fn updater_keeps_https_endpoint_and_pubkey() {
        let u = updater();
        let endpoints = u["endpoints"].as_array().expect("endpoints");
        assert!(!endpoints.is_empty());
        assert!(endpoints
            .iter()
            .all(|e| e.as_str().is_some_and(|s| s.starts_with("https://"))));
        assert!(u["pubkey"].as_str().is_some_and(|k| !k.is_empty()));
        assert_ne!(
            u["dangerousInsecureTransportProtocol"],
            serde_json::Value::Bool(true)
        );
    }
}
