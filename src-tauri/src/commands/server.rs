//! Backend server lifecycle and availability probes.

use once_cell::sync::Lazy;
use tauri::{Emitter, State};

use super::{map_err, ServerHandle};
use crate::backend_process::ServerStatus;
use crate::settings;

/// Process-static client for the Ollama availability probe. Rebuilding a
/// `reqwest::Client` per call (TLS ctx + connection pool init) is wasteful when
/// the model picker / setup wizard hammer this; one shared client with the 1s
/// probe ceiling is reused for the app's lifetime.
static OLLAMA_PROBE_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    crate::fixed::fixed_client(
        crate::net::loopback_client_builder().timeout(std::time::Duration::from_secs(1)),
    )
});

#[tauri::command]
pub async fn start_server(
    model: String,
    backend: String,
    state: State<'_, ServerHandle>,
    app: tauri::AppHandle,
) -> Result<ServerStatus, String> {
    let status = start_model(&state, model, backend).await?;
    let _ = app.emit("server-status", &status);
    if let (true, Some(model), Some(backend)) = (status.running, &status.model, &status.backend) {
        remember_model(model, backend);
    }
    Ok(status)
}

/// Keep the model for the next launch and for the quick prompt. Best effort: a
/// settings file that cannot be written must not stop a model that runs.
fn remember_model(model: &str, backend: &str) {
    let _guard = settings::lock_for_update();
    let Ok(mut s) = settings::load_for_update() else {
        return;
    };
    if s.last_model.as_deref() == Some(model) && s.last_backend.as_deref() == Some(backend) {
        return;
    }
    s.last_model = Some(model.into());
    s.last_backend = Some(backend.into());
    let _ = settings::save(&s);
}

/// Validate the pick, finish its download if needed, and start it.
async fn start_model(
    state: &ServerHandle,
    model: String,
    backend: String,
) -> Result<ServerStatus, String> {
    if backend != "mlx" && backend != "ollama" {
        return Err(format!("invalid backend: {backend}"));
    }
    if model.trim().is_empty() {
        return Err("model id must not be empty".into());
    }
    // The model string is forwarded as `--model <model>`
    // argv to the spawned process. Without character validation a model id
    // beginning with `--` (e.g. `--trust-remote-code`) is parsed by clap as
    // a server flag rather than as the model name. The pull paths already
    // validate via these regexes — do the same on start.
    match backend.as_str() {
        "ollama" => super::validate_ollama_name(&model)?,
        "mlx" => super::validate_hf_repo(&model)?,
        _ => unreachable!("backend already validated above"),
    }
    let request = state.begin_request();
    if backend == "mlx" {
        // The server itself runs offline, so every file has to be here first.
        super::models::complete_hf_download(&model).await?;
        let options = crate::mlx_server::LaunchOptions::from_settings();
        if let Some(draft) = options.draft_model {
            super::models::complete_hf_download(&draft).await?;
        }
        if !state.is_latest_request(request) {
            return Ok(state.status().await);
        }
    }
    state.start(model, backend).await.map_err(map_err)
}

/// How the app's own windows reach the running MLX server.
#[derive(serde::Serialize)]
pub struct MlxAccess {
    base_url: String,
    token: String,
}

/// Address and one-launch secret of the MLX server for `model`, waiting while
/// it loads. If another model is running it is switched to `model`; if nothing
/// is running this fails, so a stopped model is never started behind the
/// user's back.
#[tauri::command]
pub async fn mlx_endpoint(
    model: String,
    state: State<'_, ServerHandle>,
) -> Result<MlxAccess, String> {
    super::validate_hf_repo(&model)?;
    let mut server = state.mlx_endpoint(&model).await.map_err(map_err)?;
    if server.is_none() {
        start_model(&state, model.clone(), "mlx".into()).await?;
        server = state.mlx_endpoint(&model).await.map_err(map_err)?;
    }
    let server =
        server.ok_or_else(|| format!("Another model was started instead of \"{model}\""))?;
    Ok(MlxAccess {
        base_url: server.base_url(),
        token: server.token().to_string(),
    })
}

#[tauri::command]
pub async fn stop_server(
    state: State<'_, ServerHandle>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    state.stop().await;
    let _ = app.emit("server-status", &state.status().await);
    Ok(())
}

#[tauri::command]
pub async fn server_status(state: State<'_, ServerHandle>) -> Result<ServerStatus, String> {
    Ok(state.status().await)
}

/// Probe for an installed MLX server by attempting its `--help`, of
/// `mlx_lm.server` or else `mlx_vlm.server`.
/// Returns Ok(true) if the binary is found (see `programs.rs`) and exits cleanly within
/// the timeout; Ok(false) on missing-binary / non-zero exit / timeout. We
/// never surface an Err here — the wizard treats "probe errored" the same
/// as "backend unavailable" and the user can still pick a different option.
#[tauri::command]
pub async fn mlx_probe() -> bool {
    for engine in crate::mlx_server::Engine::ALL {
        if let Some(program) = engine.find() {
            if answers_help(&program).await {
                return true;
            }
        }
    }
    false
}

async fn answers_help(program: &std::path::Path) -> bool {
    const MLX_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
    // Under the model server's own sandbox and offline environment.
    let mut cmd = crate::mlx_server::server_command(program);
    cmd.arg("--help")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let _leftovers = crate::mlx_server::Leftovers::of(&cmd);
    if crate::mlx_server::start_alone(&mut cmd).is_err() {
        return false;
    }
    let fut = cmd.status();
    match tokio::time::timeout(MLX_PROBE_TIMEOUT, fut).await {
        Ok(Ok(status)) => status.success(),
        _ => false,
    }
}

/// Probe for a running Ollama daemon via the official tags endpoint with a
/// 1s hard ceiling. Hardcoded to localhost:11434 so there's no SSRF surface
/// (the URL isn't user-controlled). Any error → false.
async fn ollama_probe() -> bool {
    match OLLAMA_PROBE_CLIENT
        .get("http://127.0.0.1:11434/api/tags")
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// Ok only when the program on Ollama's port may be sent a person's text
/// (see `backend_process::verify_ollama_listener`); otherwise why not, and
/// whether nothing listens there at all. The window calls this right before
/// every request to Ollama that carries one.
#[tauri::command]
pub async fn ollama_listener_check() -> Result<(), crate::backend_process::OllamaRefusal> {
    crate::backend_process::ollama_listener_verdict().await
}

/// Tri-state Ollama detection for the setup wizard: distinguishes a RUNNING
/// daemon from "installed but not started" from "not installed" — so the wizard
/// can tell the user to *run* Ollama (`ollama serve`) vs *download* it. Returns
/// `"running" | "stopped" | "absent"`.
#[tauri::command]
pub async fn ollama_status() -> &'static str {
    if ollama_probe().await {
        return "running";
    }
    if ollama_binary_present() {
        "stopped"
    } else {
        "absent"
    }
}

/// Whether the running Ollama service is one Froglips started with the proxy
/// setting in effect (see `backend_process::ollama_service`).
#[tauri::command]
pub async fn ollama_service_status() -> crate::backend_process::OllamaServiceStatus {
    crate::backend_process::ollama_service_status().await
}

/// True if the Ollama binary/app appears installed. Checks the common install
/// locations + `~/.ollama` + every PATH entry (Finder-launched apps get a
/// minimal PATH, hence the fixed-path fallback).
fn ollama_binary_present() -> bool {
    use std::path::Path;
    const FIXED: &[&str] = &[
        "/usr/local/bin/ollama",
        "/opt/homebrew/bin/ollama",
        "/Applications/Ollama.app",
    ];
    if FIXED.iter().any(|p| Path::new(p).exists()) {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        if home.join(".ollama").exists() {
            return true;
        }
    }
    crate::programs::find("ollama").is_some()
}
