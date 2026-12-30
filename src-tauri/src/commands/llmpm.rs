//! llmpm integration — drive the `llmpm` CLI (an LLM package manager that
//! installs HuggingFace models and serves them over an OpenAI-compatible HTTP
//! API). Froglips uses it as a model SOURCE: install + serve a model, then
//! talk to its `http://127.0.0.1:<port>/v1` endpoint through the existing
//! custom-backend chat path (loopback is allowed by the SSRF guard).
//!
//! Design notes:
//!   * We never parse llmpm's rich CLI tables. Installed models are read from
//!     llmpm's own model folders and registry, and a running server's model
//!     list comes from its own `/v1/models` JSON.
//!   * Exactly one `llmpm serve` child is managed at a time. It runs offline,
//!     with a minimal environment and the credential sandbox, and is refused a
//!     model that ships Python code: llmpm loads models with remote code on.
//!   * It runs under a small embedded guard (`llmpm_guard.py`): every request
//!     needs a per-launch secret and the exact loopback Host, none may come
//!     from a web page, and the server exits with the app.
//!   * The server counts as ready only once that child itself listens on
//!     127.0.0.1 and answers there, and chats reach it only while it runs.
//!   * Binary discovery: `LLMPM_BIN` env → `~/.llmpm/venv` → the system and
//!     app folders of `programs.rs`, each only where the agent sandbox cannot
//!     change the program or the code it loads.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::Emitter;
use tokio::process::Command;

const LLMPM_HOST: &str = "127.0.0.1";

const GUARD: &str = include_str!("../llmpm_guard.py");

/// Id of the custom backend the llmpm panel registers for the served model.
pub const BACKEND_ID: &str = "llmpm-local";

/// How long a model may take to load before its start is given up.
const READY_WAIT: Duration = Duration::from_secs(300);

/// A port nothing listens on right now. Only a starting point: the port the
/// child really listens on is read back from the child itself.
fn free_port() -> Result<u16, String> {
    std::net::TcpListener::bind((LLMPM_HOST, 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| format!("no free local port: {e}"))
}

fn base_url(port: u16) -> String {
    format!("http://{LLMPM_HOST}:{port}")
}

/// One managed `llmpm serve` child + what it's serving.
#[derive(Default)]
pub struct LlmpmState {
    inner: Mutex<Option<ServeProc>>,
}

impl LlmpmState {
    fn lock(&self) -> MutexGuard<'_, Option<ServeProc>> {
        // Recover the guard even if a prior panic poisoned the mutex, so stop
        // is never silently defeated (e.g. during app-exit teardown).
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }
}

struct ServeProc {
    child: crate::mlx_server::ServerChild,
    pid: u32,
    repo: String,
    /// The launch secret every request to this server must carry.
    token: String,
    /// Set once the child itself was seen listening on this loopback port.
    port: Option<u16>,
}

impl ServeProc {
    fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

#[derive(Serialize)]
pub struct LlmpmAvailability {
    pub available: bool,
    pub bin: Option<String>,
    /// Why llmpm cannot be used, when it cannot.
    pub reason: Option<String>,
}

#[derive(Serialize)]
pub struct LlmpmModel {
    pub repo: String,
    /// "gguf" | "transformers" | "unknown" — inferred from the on-disk files.
    pub backend: String,
}

#[derive(Serialize, Debug)]
pub struct LlmpmServeStatus {
    pub serving: bool,
    pub repo: Option<String>,
    pub port: Option<u16>,
    /// `http://127.0.0.1:<port>` when serving — the base_url to register as a
    /// custom backend (requests go to `<base_url>/v1/...`).
    pub base_url: Option<String>,
}

/// Resolve the `llmpm` executable: `LLMPM_BIN` (the user's own choice, an
/// absolute path), llmpm's own environment, then the folders `programs.rs`
/// trusts. Only paths the agent sandbox cannot change are used.
fn llmpm_bin() -> Option<PathBuf> {
    crate::programs::find("llmpm")
}

/// Why [`llmpm_bin`] found nothing, and how to install llmpm where it does.
fn llmpm_missing() -> String {
    crate::programs::not_found_message(
        "llmpm",
        None,
        "Install it into its own environment with: python3 -m venv ~/.llmpm/venv && \
         ~/.llmpm/venv/bin/pip install llmpm (pipx install llmpm and Homebrew also work).",
    )
}

/// llmpm's home: `LLMPM_HOME` when set to an absolute path, else `~/.llmpm`.
/// Every llmpm child is given it, so the CLI never switches to a project-local
/// home and installs, listing and serving all use the same models.
fn llmpm_home() -> Option<PathBuf> {
    std::env::var_os("LLMPM_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| dirs::home_dir().map(|h| h.join(".llmpm")))
}

#[tauri::command]
pub fn llmpm_available() -> LlmpmAvailability {
    match llmpm_bin() {
        Some(p) => LlmpmAvailability {
            available: true,
            bin: Some(p.display().to_string()),
            reason: None,
        },
        None => LlmpmAvailability {
            available: false,
            bin: None,
            reason: Some(llmpm_missing()),
        },
    }
}

/// List installed models by scanning `<llmpm home>/models/<org>/<name>/`.
/// Robust against the CLI's un-parseable output. Backend is inferred from
/// whether a `.gguf` file is present in the model dir.
#[tauri::command(async)]
pub fn llmpm_installed_models() -> Result<Vec<LlmpmModel>, String> {
    let root = llmpm_home()
        .ok_or("cannot resolve home directory")?
        .join("models");
    let mut out = Vec::new();
    let orgs = match std::fs::read_dir(&root) {
        Ok(r) => r,
        // Not installed yet / no models dir → empty list, not an error.
        Err(_) => return Ok(out),
    };
    for org in orgs.flatten() {
        if !org.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let org_name = org.file_name().to_string_lossy().to_string();
        let Ok(names) = std::fs::read_dir(org.path()) else {
            continue;
        };
        for name in names.flatten() {
            if !name.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let model_name = name.file_name().to_string_lossy().to_string();
            let backend = infer_backend(&name.path());
            out.push(LlmpmModel {
                repo: format!("{org_name}/{model_name}"),
                backend,
            });
        }
    }
    out.sort_by(|a, b| a.repo.cmp(&b.repo));
    Ok(out)
}

fn infer_backend(dir: &std::path::Path) -> String {
    let names: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    // A GGUF model often ships a config.json too, so .gguf decides first.
    if names.iter().any(|n| n.ends_with(".gguf")) {
        "gguf".to_string()
    } else if names
        .iter()
        .any(|n| n == "config.json" || n.ends_with(".safetensors"))
    {
        "transformers".to_string()
    } else {
        "unknown".to_string()
    }
}

/// Install a model via `llmpm install <repo> [--quant <q>]`. Streams stdout/
/// stderr lines as `llmpm-install-progress` events; resolves when the process
/// exits. `quant` (GGUF only) makes the install non-interactive.
#[tauri::command]
pub async fn llmpm_install(
    repo: String,
    quant: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let repo = repo.trim().to_string();
    validate_repo(&repo)?;
    // Downloads wait while the proxy choice is unknown.
    crate::net::check_not_held()?;
    let bin = llmpm_bin().ok_or_else(llmpm_missing)?;
    let home = llmpm_home().ok_or("cannot resolve home directory")?;
    let mut cmd = Command::new(&bin);
    cmd.arg("install").arg(&repo);
    if let Some(q) = quant.as_deref() {
        validate_quant(q)?;
        cmd.arg("--quant").arg(q);
    }
    cmd.env("NO_COLOR", "1")
        .env("LLMPM_HOME", &home)
        // Downloads go through the configured proxy, never around it.
        .envs(crate::net::proxy_env())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn llmpm install: {e}"))?;

    // Drain both pipes, emitting trimmed lines as progress.
    if let Some(out) = child.stdout.take() {
        tokio::spawn(forward_progress(out, app.clone(), repo.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(forward_progress(err, app.clone(), repo.clone()));
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("llmpm install failed: {e}"))?;
    if !status.success() {
        return Err(format!(
            "llmpm install exited with status {}",
            status.code().unwrap_or(-1)
        ));
    }
    Ok(())
}

/* ── Checking a model before it is served ─────────────────────────────── */

/// Largest settings file read; a bigger one is refused rather than skipped.
const CONFIG_CAP: u64 = crate::util::MODEL_JSON_CAP;
/// How deep and how many entries of a model folder are checked.
const SCAN_DEPTH: usize = 8;
const SCAN_ENTRIES: usize = 50_000;

/// Parse JSON as Python's `json` module reads it, which also accepts `NaN`
/// and `Infinity` as values. None when it is not JSON.
fn parse_json(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes)
        .ok()
        .or_else(|| serde_json::from_slice(&without_non_finite(bytes)).ok())
}

/// `bytes` with every `NaN`, `Infinity` and `-Infinity` outside a string
/// replaced by `null`.
fn without_non_finite(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            out.push(b);
            if b == b'\\' {
                if let Some(&next) = bytes.get(i + 1) {
                    out.push(next);
                    i += 1;
                }
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        let rest = &bytes[i..];
        if let Some(word) = [&b"-Infinity"[..], b"Infinity", b"NaN"]
            .into_iter()
            .find(|w| rest.starts_with(w))
        {
            out.extend_from_slice(b"null");
            i += word.len();
            continue;
        }
        if b == b'"' {
            in_string = true;
        }
        out.push(b);
        i += 1;
    }
    out
}

/// Whether transformers or diffusers read the file `name` (folded with
/// [`crate::security_manifest::fold_name`], so every spelling macOS opens
/// under the same name matches) as settings that can name model code: any
/// `*config.json`, transformers' versioned `config.<version>.json` (chosen
/// through `configuration_files`), and diffusers' `model_index.json` and
/// `modular_model_index.json`.
fn is_settings_file(name: &str) -> bool {
    name.ends_with("config.json")
        || name.ends_with("model_index.json")
        || (name.starts_with("config.") && name.ends_with(".json"))
}

/// A Python module name (`diffusers`, `onnxruntime.training`), which can
/// never name a path, so the loader imports an installed package or a file
/// inside the model folder.
fn is_module_name(s: &str) -> bool {
    !s.is_empty()
        && s.split('.').all(|part| {
            part.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// The versioned settings files `value` makes transformers load in its place:
/// the `configuration_files` names it would pick (`config.<version>.json`).
fn listed_settings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .get("configuration_files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|n| n.starts_with("config.") && n.ends_with(".json") && *n != "config.json")
}

/// The setting in a model's settings file `name` (folded) that makes
/// transformers, diffusers or mlx-lm load Python code that came with the
/// model or lies outside its folder.
fn code_setting(value: &Value, name: &str) -> Option<&'static str> {
    fn nested(value: &Value) -> Option<&'static str> {
        match value {
            Value::Object(map) => map.iter().find_map(|(k, v)| match k.as_str() {
                "auto_map" => Some("auto_map"),
                "custom_pipelines" => Some("custom_pipelines"),
                // diffusers loads a custom pipeline from `[file, class]`.
                "_class_name" if v.is_array() => Some("_class_name"),
                _ => nested(v),
            }),
            Value::Array(items) => items.iter().find_map(nested),
            _ => None,
        }
    }
    if value.get("model_file").is_some_and(|f| !f.is_null()) {
        return Some("model_file");
    }
    // diffusers components are `[library, class]`; a library that is a path
    // loads `<library>.py` from wherever it points.
    if name.ends_with("model_index.json") {
        if let Value::Object(map) = value {
            let path_library = map.values().any(|v| {
                v.as_array()
                    .and_then(|parts| parts.first())
                    .and_then(Value::as_str)
                    .is_some_and(|lib| !is_module_name(lib))
            });
            if path_library {
                return Some("a component library that is a path");
            }
        }
    }
    nested(value)
}

/// The setting in an adapter's settings file `name` (folded) that makes
/// transformers load another model in its place: `base_model_name_or_path`
/// in `adapter_config.json`. Whatever it names (a path, or a repo id that
/// offline loading finds in the local Hugging Face cache) lies outside the
/// folder that was checked.
fn base_model_setting(value: &Value, name: &str) -> Option<&'static str> {
    (name.ends_with("adapter_config.json")
        && value
            .get("base_model_name_or_path")
            .is_some_and(|v| !v.is_null()))
    .then_some("base_model_name_or_path")
}

/// Errors if serving the model in `dir` could run Python that came with it: a
/// Python file anywhere in the folder, a settings file naming model code, or
/// an adapter that loads another model from outside the folder. llmpm loads
/// models with remote code allowed, so any of them would run.
fn check_no_shipped_code(dir: &Path, repo: &str) -> Result<(), String> {
    let ships_code = |what: &str| {
        format!(
            "\"{repo}\" ships its own Python code ({what}), which llmpm would run on this Mac, \
             so Froglips will not serve it. Choose a GGUF build of this model instead"
        )
    };
    let loads_other = |what: &str| {
        format!(
            "\"{repo}\" is an adapter that loads another model from outside its folder \
             ({what}), whose code llmpm would run unchecked, so Froglips will not serve it. \
             Choose a GGUF build of the full model instead"
        )
    };
    let unchecked = |why: String| {
        format!("\"{repo}\" could not be checked ({why}), so Froglips will not serve it")
    };
    // Read one settings file; errs when it names code.
    let check_settings = |path: &Path, shown: &str, name: &str| -> Result<Value, String> {
        let bytes = crate::util::read_capped(path, CONFIG_CAP).map_err(|e| {
            if e.kind() == std::io::ErrorKind::FileTooLarge {
                unchecked(format!("{shown} is too large"))
            } else {
                unchecked(e.to_string())
            }
        })?;
        let value = parse_json(&bytes).ok_or_else(|| unchecked(format!("{shown} is not JSON")))?;
        if let Some(setting) = code_setting(&value, name) {
            return Err(ships_code(&format!("{shown}: {setting}")));
        }
        if let Some(setting) = base_model_setting(&value, name) {
            return Err(loads_other(&format!("{shown}: {setting}")));
        }
        Ok(value)
    };
    let mut entries = 0usize;
    let mut folders = vec![(dir.to_path_buf(), 0usize)];
    while let Some((folder, depth)) = folders.pop() {
        let listing = std::fs::read_dir(&folder).map_err(|e| unchecked(e.to_string()))?;
        for entry in listing {
            let entry = entry.map_err(|e| unchecked(e.to_string()))?;
            entries += 1;
            if entries > SCAN_ENTRIES {
                return Err(unchecked("too many files".into()));
            }
            let path = entry.path();
            let shown = path
                .strip_prefix(dir)
                .unwrap_or(&path)
                .display()
                .to_string();
            // Follows links, as the loader does; a dangling one loads nothing.
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                if depth + 1 >= SCAN_DEPTH {
                    return Err(unchecked("folders nested too deeply".into()));
                }
                folders.push((path, depth + 1));
                continue;
            }
            // Folded as macOS compares names, so `conﬁg.json` counts as the
            // `config.json` the loader opens.
            let name = crate::security_manifest::fold_name(&entry.file_name().to_string_lossy());
            if [".py", ".pyc", ".pyo", ".pyw"]
                .iter()
                .any(|ext| name.ends_with(ext))
            {
                return Err(ships_code(&shown));
            }
            if is_settings_file(&name) {
                let value = check_settings(&path, &shown, &name)?;
                // A listed versioned file is also read under the name the
                // loader opens, so the file system picks the same file for both.
                for listed in listed_settings(&value) {
                    let shown_listed = format!("{shown}: {listed}");
                    if listed.contains(['/', '\0']) {
                        return Err(unchecked(format!(
                            "{shown_listed} is not a plain file name"
                        )));
                    }
                    let listed_path = folder.join(listed);
                    if std::fs::metadata(&listed_path).is_ok_and(|m| m.is_file()) {
                        check_settings(
                            &listed_path,
                            &shown_listed,
                            &crate::security_manifest::fold_name(listed),
                        )?;
                    }
                }
            }
        }
    }
    Ok(())
}

/// The folder llmpm loads `repo` from, as its registry records it.
fn installed_dir(home: &Path, repo: &str) -> Result<PathBuf, String> {
    let not_installed =
        || format!("\"{repo}\" is not installed through llmpm yet. Install it first");
    let file = home.join("registry.json");
    let bytes = match crate::util::read_capped(&file, CONFIG_CAP) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::FileTooLarge => {
            return Err("llmpm's list of installed models is too large to read".into())
        }
        Err(_) => return Err(not_installed()),
    };
    let registry = parse_json(&bytes)
        .ok_or("llmpm's list of installed models could not be read. Install the model again")?;
    let path = registry
        .get("models")
        .and_then(|m| m.get(repo))
        .and_then(|e| e.get("path"))
        .and_then(Value::as_str)
        .ok_or_else(not_installed)?;
    let dir = PathBuf::from(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!(
            "The files of \"{repo}\" are missing. Install it again"
        ));
    }
    Ok(dir)
}

/* ── Serving ──────────────────────────────────────────────────────────── */

/// The Python that runs `llmpm serve`: the one of llmpm's managed environment
/// when it exists (the CLI re-runs itself there anyway), else the CLI's own
/// with that re-run off, so it never tries to build the environment inside the
/// sandbox.
struct ServeCommand {
    python: PathBuf,
    env: Vec<(OsString, OsString)>,
}

fn serve_command(bin: &Path, user_home: Option<&Path>) -> Result<ServeCommand, String> {
    let managed = user_home
        .map(|h| h.join(".llmpm/venv/bin/python"))
        .filter(|p| p.is_file());
    Ok(match managed {
        Some(python) => ServeCommand {
            python,
            env: Vec::new(),
        },
        None => ServeCommand {
            python: crate::mlx_server::python_for(bin).map_err(|_| {
                format!(
                    "could not tell which Python runs {}. Reinstall it with: pip install -U llmpm",
                    bin.display()
                )
            })?,
            env: vec![("LLPM_NO_VENV".into(), "1".into())],
        },
    })
}

/// Last lines the child printed, kept to explain a failed start.
type Output = Arc<Mutex<VecDeque<String>>>;
const OUTPUT_LINES: usize = 40;

fn keep_output<R>(reader: R, output: &Output)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let output = Arc::clone(output);
    tokio::spawn(crate::mlx_server::for_each_line(reader, move |line| {
        let line = clean_progress_line(&line);
        if !line.trim().is_empty() {
            let mut lines = output.lock().unwrap_or_else(|p| p.into_inner());
            if lines.len() >= OUTPUT_LINES {
                lines.pop_front();
            }
            lines.push_back(line.trim().to_string());
        }
        true
    }));
}

fn stopped_early(repo: &str, output: &Output) -> String {
    let lines = output.lock().unwrap_or_else(|p| p.into_inner());
    let tail: Vec<&str> = lines
        .iter()
        .rev()
        .take(3)
        .rev()
        .map(String::as_str)
        .collect();
    if tail.is_empty() {
        format!("llmpm serve stopped before {repo} was ready")
    } else {
        format!(
            "llmpm serve stopped before {repo} was ready: {}",
            tail.join(" · ")
        )
    }
}

/// The 127.0.0.1 port that process `pid` itself listens on, preferring `want`.
async fn listening_port(pid: u32, want: u16) -> Option<u16> {
    let (pid, address) = (pid.to_string(), format!("-iTCP@{LLMPM_HOST}"));
    let lsof = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-a", "-p", pid.as_str()])
        .args([address.as_str(), "-sTCP:LISTEN", "-Fn"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(10), lsof)
        .await
        .ok()?
        .ok()?;
    let prefix = format!("n{LLMPM_HOST}:");
    let ports: Vec<u16> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.strip_prefix(&prefix)?.parse().ok())
        .collect();
    ports
        .iter()
        .copied()
        .find(|&p| p == want)
        .or_else(|| ports.first().copied())
}

/// What the server on `port` says to a request with `token`, or with none.
async fn probe(port: u16, token: Option<&str>) -> Option<reqwest::StatusCode> {
    let mut request = crate::mlx_server::loopback_client()
        .get(format!("{}/v1/models", base_url(port)))
        .timeout(Duration::from_secs(3));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    request.send().await.ok().map(|r| r.status())
}

/// True while the child `pid` is the current one and still running.
fn is_current(state: &LlmpmState, pid: u32) -> bool {
    state
        .lock()
        .as_mut()
        .is_some_and(|p| p.pid == pid && p.running())
}

fn mark_ready(state: &LlmpmState, pid: u32, port: u16) -> bool {
    let mut guard = state.lock();
    let Some(p) = guard.as_mut().filter(|p| p.pid == pid) else {
        return false;
    };
    if !p.running() {
        return false;
    }
    p.port = Some(port);
    crate::agent::shell::set_model_server_port("llmpm", Some(port));
    true
}

fn stop_if_current(state: &LlmpmState, pid: u32) {
    let mut guard = state.lock();
    if guard.as_ref().is_some_and(|p| p.pid == pid) {
        crate::agent::shell::set_model_server_port("llmpm", None);
        if let Some(mut p) = guard.take() {
            let _ = p.child.start_kill();
            p.child.stop_leftovers();
        }
    }
}

/// Start `llmpm serve` for `repo`, asking for port `requested`, and wait until
/// the child itself listens on 127.0.0.1 and answers there. Whatever else
/// listens on that port, or on another address with it, is never used.
async fn start(
    state: &LlmpmState,
    serve: &ServeCommand,
    home: &Path,
    repo: &str,
    requested: u16,
    wait: Duration,
) -> Result<LlmpmServeStatus, String> {
    // Stop any existing serve first (one model at a time).
    stop_inner(state);
    let token = crate::mlx_server::random_hex().map_err(|e| e.to_string())?;
    let boot = serde_json::json!({
        "source": GUARD,
        "token": &token,
        "argv": ["serve", repo, "--port", requested.to_string(), "--host", LLMPM_HOST],
    });
    let mut cmd = crate::mlx_server::guarded_command(&serve.python);
    cmd.envs(serve.env.iter().cloned())
        .env("LLMPM_HOME", home)
        .env("NO_COLOR", "1");
    let mut child = crate::mlx_server::spawn_guarded(cmd, &boot)
        .await
        .map_err(|e| format!("failed to start llmpm serve: {e:#}"))?;
    let pid = child.id().ok_or("llmpm serve exited at once")?;
    let output = Output::default();
    if let Some(out) = child.stdout.take() {
        keep_output(out, &output);
    }
    if let Some(err) = child.stderr.take() {
        keep_output(err, &output);
    }
    *state.lock() = Some(ServeProc {
        child,
        pid,
        repo: repo.to_string(),
        token: token.clone(),
        port: None,
    });

    // Model load can take minutes; llmpm listens only once it is done.
    let deadline = Instant::now() + wait;
    loop {
        if !is_current(state, pid) {
            return Err(stopped_early(repo, &output));
        }
        if let Some(port) = listening_port(pid, requested).await {
            if probe(port, None).await.is_some_and(|s| s.is_success()) {
                stop_if_current(state, pid);
                return Err(
                    "This version of llmpm is not supported by Froglips: its server answers \
                     requests without the launch secret"
                        .into(),
                );
            }
            // Checked again after the request, so the answer came from the
            // child's own listener and not from one that replaced it.
            if probe(port, Some(&token))
                .await
                .is_some_and(|s| s.is_success())
                && listening_port(pid, port).await == Some(port)
                && mark_ready(state, pid, port)
            {
                return Ok(LlmpmServeStatus {
                    serving: true,
                    repo: Some(repo.to_string()),
                    port: Some(port),
                    base_url: Some(base_url(port)),
                });
            }
        }
        if Instant::now() >= deadline {
            stop_if_current(state, pid);
            return Err(format!(
                "llmpm serve did not get {repo} ready within {}s",
                wait.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Serve an installed model and return the base_url to register as a custom
/// backend. Refused for a model that ships its own Python code.
#[tauri::command]
pub async fn llmpm_serve(
    repo: String,
    state: tauri::State<'_, LlmpmState>,
) -> Result<LlmpmServeStatus, String> {
    let repo = repo.trim().to_string();
    validate_repo(&repo)?;
    let bin = llmpm_bin().ok_or_else(llmpm_missing)?;
    let home = llmpm_home().ok_or("cannot resolve home directory")?;
    check_no_shipped_code(&installed_dir(&home, &repo)?, &repo)?;
    // llmpm always loads models with remote code allowed, so it never runs
    // outside the sandbox.
    if crate::mlx_server::active_sandbox().is_none() {
        return Err(
            "The macOS sandbox is not working on this Mac, and llmpm loads models with \
             their own code allowed, so Froglips serves llmpm models only inside that \
             sandbox."
                .into(),
        );
    }
    let serve = serve_command(&bin, dirs::home_dir().as_deref())?;
    start(&state, &serve, &home, &repo, free_port()?, READY_WAIT).await
}

/// The secret for the llmpm server started here, if it is still running at
/// `base`. Its child holds that loopback port for as long as it runs.
pub fn live_token(state: &LlmpmState, base: &str) -> Result<String, String> {
    let mut guard = state.lock();
    let live = guard.as_mut().and_then(|p| {
        let port = p.port.filter(|_| p.running())?;
        Some((port, p.token.clone()))
    });
    match live {
        Some((port, token)) if base.trim_end_matches('/') == base_url(port) => Ok(token),
        _ => Err(
            "llmpm is not serving this model any more. Serve it again from the llmpm tab \
             of the Model Library"
                .into(),
        ),
    }
}

#[tauri::command]
pub fn llmpm_stop(state: tauri::State<'_, LlmpmState>) -> Result<(), String> {
    stop_inner(&state);
    Ok(())
}

#[tauri::command]
pub fn llmpm_serve_status(state: tauri::State<'_, LlmpmState>) -> LlmpmServeStatus {
    let mut guard = state.lock();
    let live = guard.as_mut().and_then(|p| {
        let port = p.port?;
        p.running().then(|| (p.repo.clone(), port))
    });
    match live {
        Some((repo, port)) => LlmpmServeStatus {
            serving: true,
            repo: Some(repo),
            port: Some(port),
            base_url: Some(base_url(port)),
        },
        None => LlmpmServeStatus {
            serving: false,
            repo: None,
            port: None,
            base_url: None,
        },
    }
}

pub(crate) fn stop_inner(state: &LlmpmState) {
    crate::agent::shell::set_model_server_port("llmpm", None);
    if let Some(mut p) = state.lock().take() {
        // SIGKILL now; `kill_on_drop` reaps when `p` drops at end of scope,
        // and what the server started stops with it.
        let _ = p.child.start_kill();
    }
}

fn validate_repo(repo: &str) -> Result<(), String> {
    let r = repo.trim();
    if r.is_empty() || r.len() > 200 {
        return Err("repo id length out of range".into());
    }
    // Conservative charset (no shell metachars, no NUL/newline/space).
    if !r
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
    {
        return Err("repo id contains invalid characters".into());
    }
    if r.contains("..") {
        return Err("repo id must not contain '..'".into());
    }
    // Anchor to exactly `org/name`, each segment starting alphanumeric. This
    // rejects multi-slash junk, and a segment beginning with `-` or `.` that
    // could be misread as a flag / hidden path by the downstream CLI.
    let segs: Vec<&str> = r.split('/').collect();
    if segs.len() != 2
        || segs
            .iter()
            .any(|s| !s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()))
    {
        return Err("repo id must be org/name (each part starting alphanumeric)".into());
    }
    Ok(())
}

fn validate_quant(q: &str) -> Result<(), String> {
    if q.len() > 32 || !q.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("invalid quant string".into());
    }
    Ok(())
}

async fn forward_progress(
    out: impl tokio::io::AsyncRead + Unpin,
    app: tauri::AppHandle,
    repo: String,
) {
    each_progress_line(out, |line| {
        let _ = app.emit(
            "llmpm-install-progress",
            serde_json::json!({ "repo": repo, "line": line }),
        );
    })
    .await;
}

/// Call `emit` for every non-empty line, including progress bars redrawn with a
/// carriage return. Only the start of a line is ever kept, and reading goes on
/// to the end so the child never blocks on a full pipe.
async fn each_progress_line(
    mut out: impl tokio::io::AsyncRead + Unpin,
    mut emit: impl FnMut(String),
) {
    use tokio::io::AsyncReadExt;
    const KEEP: usize = 4096;
    let mut line: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut finish = |line: &mut Vec<u8>| {
        let text = clean_progress_line(&String::from_utf8_lossy(line));
        if !text.trim().is_empty() {
            emit(text);
        }
        line.clear();
    };
    loop {
        let n = out.read(&mut chunk).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        for &b in &chunk[..n] {
            if b == b'\n' || b == b'\r' {
                finish(&mut line);
            } else if line.len() < KEEP {
                line.push(b);
            }
        }
    }
    finish(&mut line);
}

/// Strip ANSI and cap the length of one progress line for the UI.
fn clean_progress_line(s: &str) -> String {
    strip_ansi(s).chars().take(512).collect()
}

/// Strip ANSI escape sequences from a CLI line so progress reads cleanly in UI.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            // Skip until a letter terminates the escape (CSI sequences).
            while let Some(&n) = chars.peek() {
                chars.next();
                if n.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn progress_lines_are_bounded_and_split() {
        let mut out = b"start\n10%\r20%\r\n\n".to_vec();
        out.extend(std::iter::repeat_n(b'x', 1_000_000));
        out.extend_from_slice(b"\xff\nend");
        let mut got = Vec::new();
        each_progress_line(out.as_slice(), |l| got.push(l)).await;
        assert_eq!(got.len(), 5);
        assert_eq!(&got[..3], ["start", "10%", "20%"]);
        assert_eq!(got[3].len(), 512);
        assert_eq!(got[4], "end");
    }

    #[test]
    fn validate_repo_accepts_hf_ids_rejects_metachars() {
        assert!(validate_repo("Qwen/Qwen2.5-0.5B-Instruct-GGUF").is_ok());
        assert!(validate_repo("org/name.with.dots").is_ok());
        assert!(validate_repo("bad;rm -rf").is_err());
        assert!(validate_repo("../etc/passwd").is_err());
        assert!(validate_repo("-flag").is_err());
        assert!(validate_repo("").is_err());
    }

    #[test]
    fn validate_quant_charset() {
        assert!(validate_quant("Q4_K_M").is_ok());
        assert!(validate_quant("Q8_0").is_ok());
        assert!(validate_quant("; rm").is_err());
    }

    #[test]
    fn strip_ansi_removes_escapes() {
        assert_eq!(strip_ansi("\x1b[32mok\x1b[0m"), "ok");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    fn model(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    #[test]
    fn models_that_ship_python_are_never_served() {
        let shipped = [
            vec![("modeling_x.py", "import os")],
            vec![("sub/dir/helper.PY", "")],
            vec![("__pycache__/m.cpython-39.pyc", "")],
            vec![("config.json", r#"{"auto_map": {"AutoModel": "m.M"}}"#)],
            vec![(
                "tokenizer_config.json",
                r#"{"auto_map": {"AutoTokenizer": ["t.T", null]}}"#,
            )],
            vec![("preprocessor_config.json", r#"{"image": {"auto_map": {}}}"#)],
            vec![("config.json", r#"{"custom_pipelines": {}}"#)],
            vec![("config.json", r#"{"model_file": "net.py"}"#)],
            vec![("unet/config.json", r#"{"auto_map": {}}"#)],
            vec![("model_index.json", r#"{"auto_map": {}}"#)],
            // Read the way Python reads it.
            vec![("config.json", r#"{"eps": NaN, "auto_map": {}}"#)],
            vec![("config.json", r#"{"auto\u005fmap": {}}"#)],
            // transformers' versioned settings, chosen by `configuration_files`.
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "configuration_files": ["config.4.0.0.json"]}"#,
                ),
                (
                    "config.4.0.0.json",
                    r#"{"auto_map": {"AutoConfig": "/elsewhere/code--mod.Cfg"}}"#,
                ),
            ],
            vec![("CONFIG.4.0.0.JSON", r#"{"auto_map": {}}"#)],
            // Spellings macOS opens under the plain name.
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "configuration_files": ["config.4.0.0.json"]}"#,
                ),
                (
                    "config.4.0.0.j\u{17F}on",
                    r#"{"auto_map": {"AutoConfig": "/elsewhere/code--mod.Cfg"}}"#,
                ),
            ],
            vec![("con\u{FB01}g.json", r#"{"auto_map": {}}"#)],
            vec![("tokenizer_con\u{FB01}g.json", r#"{"auto_map": {}}"#)],
            vec![("model_index.j\u{17F}on", r#"{"auto_map": {}}"#)],
            vec![(
                "preprocessor_con\u{FB01}g.j\u{17F}on",
                r#"{"auto_map": {}}"#,
            )],
            vec![("modular_model_index.json", r#"{"auto_map": {}}"#)],
            // diffusers code from a custom pipeline or a component path.
            vec![(
                "model_index.json",
                r#"{"_class_name": ["/elsewhere/p", "P"]}"#,
            )],
            vec![("unet/config.json", r#"{"_class_name": ["pipe", "P"]}"#)],
            vec![(
                "model_index.json",
                r#"{"_class_name": "StableDiffusionPipeline", "unet": ["/elsewhere/m", "U"]}"#,
            )],
            vec![("model_index.json", r#"{"vae": ["../m", "V"]}"#)],
        ];
        for files in shipped {
            let dir = model(&files);
            let e = check_no_shipped_code(dir.path(), "org/m").unwrap_err();
            assert!(e.contains("ships its own Python code"), "{files:?}: {e}");
        }
        // An adapter loads its base model, which was never checked, in its
        // place: a path, or a repo id found in the local cache.
        let cached = [
            "/Users/u/.cache/huggingface/hub/models--e--h",
            "snapshots/abc",
        ]
        .join("/");
        for base in [cached.as_str(), "e/h", "../other", "/elsewhere/m"] {
            let adapter = serde_json::json!({"peft_type": "LORA", "base_model_name_or_path": base});
            for (name, text) in [
                ("adapter_config.json".to_string(), adapter.to_string()),
                ("ADAPTER_CON\u{FB01}G.JSON".to_string(), adapter.to_string()),
                (
                    "text_encoder/adapter_config.json".to_string(),
                    adapter.to_string(),
                ),
            ] {
                let dir = model(&[(name.as_str(), text.as_str()), ("config.json", "{}")]);
                let e = check_no_shipped_code(dir.path(), "org/m").unwrap_err();
                assert!(e.contains("loads another model"), "{name} {base}: {e}");
                assert!(e.contains("base_model_name_or_path"), "{e}");
            }
        }
        for files in [
            vec![("config.json", "{not json")],
            vec![("config.json", r#"{"x": "\ud800"}"#)],
            vec![("con\u{FB01}g.json", "{not json")],
            vec![(
                "config.json",
                r#"{"configuration_files": ["config.1/../../x.json"]}"#,
            )],
        ] {
            let dir = model(&files);
            let e = check_no_shipped_code(dir.path(), "org/m").unwrap_err();
            assert!(e.contains("could not be checked"), "{files:?}: {e}");
        }
    }

    #[test]
    fn plain_models_are_served() {
        for files in [
            vec![
                ("model-Q4_K_M.gguf", "GGUF"),
                (".cache/huggingface/download/m.metadata", "x"),
            ],
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "eps": -Infinity, "model_file": null}"#,
                ),
                (
                    "tokenizer_config.json",
                    r#"{"tokenizer_class": "LlamaTokenizer", "s": "NaN \" auto_map"}"#,
                ),
                (
                    "tokenizer.json",
                    r#"{"auto_map": "only tokenizer settings name code"}"#,
                ),
                ("model.safetensors", ""),
                ("README.md", "pip install x; python run.py"),
            ],
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "configuration_files": ["config.4.0.0.json"]}"#,
                ),
                ("config.4.0.0.json", r#"{"model_type": "llama"}"#),
                ("tokenizer.4.0.0.json", r#"{"auto_map": "tokenizer data"}"#),
            ],
            // A listed file that is not there loads nothing; other names
            // with non-ASCII letters are ordinary files.
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "configuration_files": ["config.9.9.9.json", "x.json", 3]}"#,
                ),
                ("con\u{FB01}g.4.0.0.json", r#"{"model_type": "llama"}"#),
                ("Stra\u{DF}e.md", "notes"),
                ("caf\u{E9}.json", r#"{"auto_map": "not a settings file"}"#),
            ],
            vec![
                (
                    "model_index.json",
                    r#"{"_class_name": "StableDiffusionPipeline", "_diffusers_version": "0.36.0",
                        "safety_checker": ["stable_diffusion", "StableDiffusionSafetyChecker"],
                        "scheduler": ["diffusers", "PNDMScheduler"],
                        "text_encoder": ["transformers", "CLIPTextModel"],
                        "image_encoder": [null, null],
                        "trainer": ["onnxruntime.training", "ORTModule"]}"#,
                ),
                (
                    "unet/config.json",
                    r#"{"_class_name": "UNet2DConditionModel"}"#,
                ),
            ],
            // Only an adapter's settings name a base model to load; a model's
            // own settings may record where it came from.
            vec![
                (
                    "config.json",
                    r#"{"model_type": "llama", "_name_or_path": "/old/place", "base_model_name_or_path": "org/base"}"#,
                ),
                (
                    "adapter_config.json",
                    r#"{"peft_type": "LORA", "base_model_name_or_path": null}"#,
                ),
            ],
        ] {
            let dir = model(&files);
            check_no_shipped_code(dir.path(), "org/m").unwrap();
        }
    }

    #[test]
    fn the_registered_folder_is_the_one_checked() {
        let home = tempfile::tempdir().unwrap();
        let installed = model(&[("config.json", "{}")]);
        let registry = serde_json::json!({"models": {
            "org/m": {"path": installed.path(), "model_type": "transformers"},
            "org/gone": {"path": home.path().join("missing")},
        }});
        // llmpm writes non-finite floats from model cards as-is.
        let text = registry.to_string().replacen('{', r#"{"score": NaN, "#, 1);
        std::fs::write(home.path().join("registry.json"), text).unwrap();
        assert_eq!(
            installed_dir(home.path(), "org/m").unwrap(),
            installed.path()
        );
        let e = installed_dir(home.path(), "org/other").unwrap_err();
        assert!(e.contains("not installed"), "{e}");
        let e = installed_dir(home.path(), "org/gone").unwrap_err();
        assert!(e.contains("missing"), "{e}");
    }

    #[test]
    fn serve_runs_in_llmpms_own_environment_when_it_has_one() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("llmpm");
        std::fs::write(&bin, "#!/usr/bin/python3\nfrom llmpm.cli import main\n").unwrap();
        let plain = serve_command(&bin, Some(home.path())).unwrap();
        assert_eq!(plain.python, Path::new("/usr/bin/python3"));
        assert_eq!(plain.env, [("LLPM_NO_VENV".into(), "1".into())]);
        let python = home.path().join(".llmpm/venv/bin/python");
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        let managed = serve_command(&bin, Some(home.path())).unwrap();
        assert_eq!(managed.python, python);
        assert!(managed.env.is_empty());
    }

    /// Stands in for llmpm's CLI: like `llmpm serve`, it moves to the next
    /// port when the one asked for is taken, and listens only after "loading".
    const FAKE_CLI: &str = r#"
import argparse, json, os, socket, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        reached = None
        if self.path.startswith("/reach/"):
            try:
                socket.create_connection(("127.0.0.1", int(self.path[7:])), 2).close()
                reached = True
            except OSError:
                reached = False
        body = json.dumps({"env": dict(os.environ), "reached": reached}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

class OwnParser(H):
    def parse_request(self):
        return BaseHTTPRequestHandler.parse_request(self)

def open_server(a):
    if a.repo == "test/raw":
        # Not built on the standard server classes, so the guard never sees it.
        listener = socket.socket()
        listener.bind((a.host, a.port))
        listener.listen()
        while True:
            conn, _ = listener.accept()
            conn.recv(65536)
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            conn.close()
    handler = OwnParser if a.repo == "test/own-parser" else H
    port = a.port
    while True:
        try:
            return HTTPServer((a.host, port), handler)
        except OSError:
            port += 1

def entry():
    p = argparse.ArgumentParser()
    p.add_argument("command"); p.add_argument("repo")
    p.add_argument("--port", type=int); p.add_argument("--host")
    a = p.parse_args()
    print("Loading", a.repo, flush=True)
    if a.repo == "test/broken":
        print("Error: this model could not be loaded", flush=True)
        sys.exit(1)
    if a.repo == "test/never-listens":
        time.sleep(60)
    time.sleep(0.5)
    open_server(a).serve_forever()
"#;

    struct Fake {
        dir: tempfile::TempDir,
        serve: ServeCommand,
    }

    /// A throwaway Python environment whose `llmpm` package is the stand-in
    /// above, so the real guard and sandbox run. None (the test is skipped) on
    /// a machine without Python 3.
    fn fake() -> Option<Fake> {
        let dir = tempfile::tempdir().unwrap();
        let venv = dir.path().join("venv");
        let made = std::process::Command::new("python3")
            .args(["-m", "venv", "--without-pip"])
            .arg(&venv)
            .status();
        if !made.is_ok_and(|s| s.success()) {
            eprintln!("skipped: no python3 that can make a venv");
            return None;
        }
        let lib = std::fs::read_dir(venv.join("lib")).unwrap().next()?.ok()?;
        let package = lib.path().join("site-packages/llmpm");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("__init__.py"), "").unwrap();
        std::fs::write(package.join("cli.py"), FAKE_CLI).unwrap();
        Some(Fake {
            serve: ServeCommand {
                python: venv.join("bin/python3"),
                env: Vec::new(),
            },
            dir,
        })
    }

    /// A listener that answers every request with 200 and records whether
    /// anything ever reached it.
    async fn squatter(addr: &str) -> (u16, Arc<AtomicBool>) {
        let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let reached = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&reached);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                seen.store(true, Ordering::SeqCst);
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                    .await;
            }
        });
        (port, reached)
    }

    async fn status_of(request: reqwest::RequestBuilder) -> u16 {
        request.send().await.unwrap().status().as_u16()
    }

    #[tokio::test]
    async fn only_the_childs_own_listener_is_used() {
        let Some(f) = fake() else { return };
        let (port, on_v4) = squatter("127.0.0.1:0").await;
        let on_v6 = match tokio::net::TcpListener::bind(("::1", port)).await {
            Ok(l) => {
                drop(l);
                Some(squatter(&format!("[::1]:{port}")).await.1)
            }
            Err(_) => None,
        };
        let state = LlmpmState::default();
        let wait = Duration::from_secs(30);
        let status = start(&state, &f.serve, f.dir.path(), "test/plain", port, wait)
            .await
            .unwrap();
        let served = status.port.unwrap();
        assert_ne!(served, port);
        assert_eq!(status.base_url.as_deref(), Some(base_url(served).as_str()));
        assert!(!on_v4.load(Ordering::SeqCst));
        assert!(on_v6.is_none_or(|v6| !v6.load(Ordering::SeqCst)));

        // Only the app, with the launch secret, the exact Host and no page origin.
        let base = status.base_url.unwrap();
        let token = live_token(&state, &base).unwrap();
        let client = crate::mlx_server::loopback_client();
        let models = format!("{base}/v1/models");
        assert_eq!(
            status_of(client.get(&models).bearer_auth(&token)).await,
            200
        );
        assert_eq!(status_of(client.get(&models)).await, 401);
        assert_eq!(
            status_of(client.get(&models).bearer_auth("wrong")).await,
            401
        );
        let page = client
            .get(&models)
            .bearer_auth(&token)
            .header("Origin", "https://example.com");
        assert_eq!(status_of(page).await, 403);
        let rebound = client
            .get(&models)
            .bearer_auth(&token)
            .header("Host", format!("localhost:{served}"));
        assert_eq!(status_of(rebound).await, 403);

        // The child runs with llmpm's home, offline, without the app's
        // environment or the secret in it, and inside the sandbox when it is
        // available.
        let elsewhere = std::net::TcpListener::bind((LLMPM_HOST, 0)).unwrap();
        let reach = format!("{base}/reach/{}", elsewhere.local_addr().unwrap().port());
        let answer: Value = client
            .get(reach)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(answer["env"]["LLMPM_HOME"], f.dir.path().to_str().unwrap());
        assert_eq!(answer["env"]["HF_HUB_OFFLINE"], "1");
        assert!(answer["env"].get("CARGO_MANIFEST_DIR").is_none());
        assert!(!answer["env"].to_string().contains(&token));
        assert_eq!(
            answer["reached"],
            crate::mlx_server::active_sandbox().is_none()
        );
        let pid = state.lock().as_ref().unwrap().pid;
        let args = std::process::Command::new("/bin/ps")
            .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        assert!(!String::from_utf8_lossy(&args.stdout).contains(&token));

        // Chats reach it only while this child serves.
        assert!(live_token(&state, &base_url(port)).is_err());
        stop_inner(&state);
        assert!(live_token(&state, &base).is_err());
    }

    #[tokio::test]
    async fn the_server_ends_with_the_app() {
        let Some(f) = fake() else { return };
        let state = LlmpmState::default();
        let wait = Duration::from_secs(30);
        start(
            &state,
            &f.serve,
            f.dir.path(),
            "test/plain",
            free_port().unwrap(),
            wait,
        )
        .await
        .unwrap();
        let pid = state.lock().as_ref().unwrap().pid;
        drop(state.lock().as_mut().unwrap().child.stdin.take());
        for _ in 0..100 {
            if !is_current(&state, pid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the llmpm server outlived the app");
    }

    #[tokio::test]
    async fn something_else_answering_never_makes_it_ready() {
        let Some(f) = fake() else { return };
        let (port, reached) = squatter("127.0.0.1:0").await;
        let state = LlmpmState::default();
        let wait = Duration::from_secs(3);
        let e = start(
            &state,
            &f.serve,
            f.dir.path(),
            "test/never-listens",
            port,
            wait,
        )
        .await
        .unwrap_err();
        assert!(e.contains("did not get"), "{e}");
        assert!(!reached.load(Ordering::SeqCst));
        assert!(state.lock().is_none());
    }

    #[tokio::test]
    async fn a_server_that_would_bypass_the_guard_is_refused() {
        let Some(f) = fake() else { return };
        let wait = Duration::from_secs(30);
        for repo in ["test/own-parser", "test/raw"] {
            let state = LlmpmState::default();
            let e = start(
                &state,
                &f.serve,
                f.dir.path(),
                repo,
                free_port().unwrap(),
                wait,
            )
            .await
            .unwrap_err();
            assert!(e.contains("not supported"), "{repo}: {e}");
            assert!(live_token(&state, "").is_err());
        }
    }

    #[tokio::test]
    async fn a_failed_start_says_why() {
        let Some(f) = fake() else { return };
        let state = LlmpmState::default();
        let wait = Duration::from_secs(30);
        let e = start(
            &state,
            &f.serve,
            f.dir.path(),
            "test/broken",
            free_port().unwrap(),
            wait,
        )
        .await
        .unwrap_err();
        assert!(e.contains("could not be loaded"), "{e}");
    }

    /// Runs the installed llmpm when pointed at a home with a small model:
    /// FROGLIPS_TEST_LLMPM_HOME=<home> FROGLIPS_TEST_LLMPM_MODEL=<org/name>.
    #[tokio::test]
    async fn the_installed_llmpm_serves_a_checked_model() {
        let (Some(home), Ok(repo), Some(bin)) = (
            std::env::var_os("FROGLIPS_TEST_LLMPM_HOME"),
            std::env::var("FROGLIPS_TEST_LLMPM_MODEL"),
            llmpm_bin(),
        ) else {
            return;
        };
        let home = PathBuf::from(home);
        check_no_shipped_code(&installed_dir(&home, &repo).unwrap(), &repo).unwrap();
        let state = LlmpmState::default();
        let serve = serve_command(&bin, dirs::home_dir().as_deref()).unwrap();
        let status = start(
            &state,
            &serve,
            &home,
            &repo,
            free_port().unwrap(),
            READY_WAIT,
        )
        .await
        .unwrap();
        let base = status.base_url.unwrap();
        let reply: Value = crate::mlx_server::loopback_client()
            .post(format!("{base}/v1/chat/completions"))
            .bearer_auth(live_token(&state, &base).unwrap())
            .json(&serde_json::json!({
                "model": repo,
                "max_tokens": 3,
                "messages": [{"role": "user", "content": "hello"}],
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            reply["choices"][0]["message"]["content"].is_string(),
            "{reply}"
        );
        stop_inner(&state);
    }

    #[test]
    fn a_gguf_file_wins_over_a_config_file() {
        let dir = std::env::temp_dir().join(format!("froglips-llmpm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["a.json", "config.json", "z.gguf"] {
            std::fs::write(dir.join(name), b"").unwrap();
        }
        assert_eq!(infer_backend(&dir), "gguf");
        std::fs::remove_file(dir.join("z.gguf")).unwrap();
        assert_eq!(infer_backend(&dir), "transformers");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
