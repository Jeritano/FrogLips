use anyhow::{Context, Result};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// Cache: model dir path → (mtime, total size bytes). Avoids walking every
/// `models--*` directory on each list call. Invalidated by mtime change.
static DIR_SIZE_CACHE: Lazy<Mutex<HashMap<PathBuf, (SystemTime, u64)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Serialize, Clone)]
pub struct ModelEntry {
    pub id: String,
    pub size_bytes: u64,
    pub backend: String, // "mlx" | "ollama" | "native"
    /// Whether the model runs on a remote host (Ollama cloud), whatever it is
    /// named locally: from the daemon's list, else the stored manifest. Left
    /// out when neither can tell.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<bool>,
}

pub fn list_mlx_models() -> Result<Vec<ModelEntry>> {
    let hub = hf_hub_dir();
    if !hub.exists() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&hub)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(rest) = name.strip_prefix("models--") else {
            continue;
        };
        // HF encodes "org/sub/name" as "org--sub--name"; replace ALL "--" → "/"
        let id = rest.replace("--", "/");
        let size_bytes = cached_dir_size(&entry.path()).unwrap_or(0);
        out.push(ModelEntry {
            id,
            size_bytes,
            backend: "mlx".into(),
            remote: None,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// Model types the built-in engine can load, by the `architectures` name in
/// `config.json` (`NormalLoaderType::from_causal_lm_name` in mistralrs).
const NATIVE_ARCHITECTURES: &[&str] = &[
    "MistralForCausalLM",
    "MixtralForCausalLM",
    "GemmaForCausalLM",
    "Gemma2ForCausalLM",
    "PhiForCausalLM",
    "Phi3ForCausalLM",
    "LlamaForCausalLM",
    "Qwen2ForCausalLM",
    "Starcoder2ForCausalLM",
    "PhiMoEForCausalLM",
    "DeepseekV2ForCausalLM",
    "DeepseekV3ForCausalLM",
    "Qwen3ForCausalLM",
    "Glm4ForCausalLM",
    "Glm4MoeLiteForCausalLM",
    "Glm4MoeForCausalLM",
    "Qwen3MoeForCausalLM",
    "SmolLM3ForCausalLM",
    "GraniteMoeHybridForCausalLM",
    "GptOssForCausalLM",
    "Qwen3NextForCausalLM",
];

/// Downloaded Hugging Face models the built-in engine can load, out of the
/// `cached` ones. Empty in a build without that engine.
fn native_models(cached: &[ModelEntry]) -> Vec<ModelEntry> {
    if !crate::native_inference::native_enabled() {
        return vec![];
    }
    let hub = hf_hub_dir();
    cached
        .iter()
        .filter(|m| native_loadable(&hub, &m.id))
        .map(|m| ModelEntry {
            backend: "native".into(),
            ..m.clone()
        })
        .collect()
}

/// Is this download complete, of a type the built-in engine knows, and not
/// quantized? MLX models are quantized in their own way, which it cannot read.
fn native_loadable(hub: &Path, repo_id: &str) -> bool {
    let Some(dir) = hf_snapshot_dir(hub, repo_id) else {
        return false;
    };
    if !dir.join("tokenizer.json").exists() || !crate::mlx_server::looks_complete(hub, repo_id) {
        return false;
    }
    let Ok(bytes) = crate::util::read_capped(&dir.join("config.json"), crate::util::MODEL_JSON_CAP)
    else {
        return false;
    };
    let Ok(config) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    let quantized = ["quantization", "quantization_config"]
        .iter()
        .any(|k| config.get(k).is_some_and(|v| !v.is_null()));
    let known = config["architectures"][0]
        .as_str()
        .is_some_and(|a| NATIVE_ARCHITECTURES.contains(&a));
    known && !quantized
}

/// Ollama daemon address for the local HTTP API. Mirrors the constants in
/// `backend_process` but kept local so this module has no cross-dep on the
/// process layer for a plain discovery call.
const OLLAMA_API_BASE: &str = "http://127.0.0.1:11434";
/// Far above any real answer from the daemon.
const OLLAMA_MAX_BODY: usize = 32 * 1024 * 1024;

/// Discover installed Ollama models. Prefers the daemon's HTTP API
/// (`GET /api/tags`) — it's more robust than parsing `ollama list`'s
/// space-aligned columns, returns exact `size` in bytes, and (via
/// `/api/show`) exposes family/capability metadata. Falls back to the
/// `ollama list` shell-out when the daemon isn't reachable (not started yet),
/// so a user who has the CLI but no running `ollama serve` still sees their
/// models.
pub fn list_ollama_models() -> Result<Vec<ModelEntry>> {
    match list_ollama_models_http() {
        Ok(v) => Ok(v),
        Err(http_err) => {
            // Daemon unreachable (common: not started). Fall back to the CLI;
            // if THAT also fails, surface the more actionable HTTP error so the
            // UI hint points at the daemon rather than a confusing parse error.
            list_ollama_models_cli().map_err(|cli_err| {
                anyhow::anyhow!("{http_err}; CLI fallback also failed: {cli_err}")
            })
        }
    }
}

/// `GET /api/tags` against the local daemon. Returns each model with its exact
/// on-disk byte size. A short timeout keeps a wedged daemon from stalling the
/// model-list call (the same budget the old CLI path used).
fn list_ollama_models_http() -> Result<Vec<ModelEntry>> {
    #[derive(serde::Deserialize)]
    struct TagsResponse {
        #[serde(default)]
        models: Vec<TagModel>,
    }
    #[derive(serde::Deserialize)]
    struct TagModel {
        #[serde(default)]
        name: String,
        #[serde(default)]
        size: u64,
        #[serde(default)]
        remote_host: Option<String>,
        #[serde(default)]
        remote_model: Option<String>,
    }

    // Blocking reqwest client (the `blocking` feature is already enabled in
    // Cargo.toml). list_ollama_models runs inside a `blocking(...)` task, so a
    // synchronous client is correct here and avoids spinning up a runtime.
    let client = crate::net::loopback_blocking_client_builder()
        .timeout(Duration::from_secs(5))
        .build()
        .context("failed to build ollama http client")?;
    let resp = client
        .get(format!("{OLLAMA_API_BASE}/api/tags"))
        .send()
        .context("ollama daemon not reachable at /api/tags")?;
    if !resp.status().is_success() {
        return Err(anyhow::anyhow!(
            "ollama /api/tags returned HTTP {}",
            resp.status()
        ));
    }
    let parsed: TagsResponse = crate::net::read_json_capped_blocking(resp, OLLAMA_MAX_BODY)
        .context("invalid /api/tags JSON")?;
    let mut out: Vec<ModelEntry> = parsed
        .models
        .into_iter()
        .filter(|m| !m.name.is_empty())
        .map(|m| {
            let remote = Some(is_remote_tag(
                m.remote_host.as_deref(),
                m.remote_model.as_deref(),
            ));
            ModelEntry {
                id: m.name,
                size_bytes: m.size,
                backend: "ollama".into(),
                remote,
            }
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// An `/api/tags` entry is remote when the daemon names a remote host or model.
fn is_remote_tag(remote_host: Option<&str>, remote_model: Option<&str>) -> bool {
    remote_host.is_some_and(|h| !h.trim().is_empty())
        || remote_model.is_some_and(|m| !m.trim().is_empty())
}

/// Largest manifest or config blob read to learn where a model runs.
const OLLAMA_STORED_JSON_MAX: u64 = 1024 * 1024;

/// Where the Ollama daemon keeps its manifests and blobs.
fn ollama_models_dir() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("OLLAMA_MODELS") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    dirs::home_dir().map(|h| h.join(".ollama").join("models"))
}

/// Manifest path (below `manifests/`) for an Ollama model name, as the daemon
/// stores it: `<host>/<namespace>/<model>/<tag>`. None for a malformed name.
fn ollama_manifest_rel(name: &str) -> Option<PathBuf> {
    let n = name.trim().to_ascii_lowercase();
    if n.is_empty() || n.len() > 512 || n.starts_with('/') {
        return None;
    }
    let last_slash = n.rfind('/');
    let (path, tag) = match n.rfind(':') {
        Some(i) if last_slash.is_none_or(|s| i > s) => (&n[..i], &n[i + 1..]),
        _ => (n.as_str(), "latest"),
    };
    let parts: Vec<&str> = path.split('/').collect();
    let (host, namespace, model) = match parts.as_slice() {
        [m] => ("registry.ollama.ai", "library", *m),
        [ns, m] => ("registry.ollama.ai", *ns, *m),
        [h, ns, m] => (*h, *ns, *m),
        _ => return None,
    };
    let plain = |s: &str, colon: bool| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') || (colon && c == ':')
            })
    };
    if !(plain(host, true) && plain(namespace, false) && plain(model, false) && plain(tag, false)) {
        return None;
    }
    Some(PathBuf::from(host).join(namespace).join(model).join(tag))
}

/// Parse a small JSON file; None when missing, oversized or not JSON.
fn read_small_json(path: &Path) -> Option<serde_json::Value> {
    let buf = crate::util::read_capped(path, OLLAMA_STORED_JSON_MAX).ok()?;
    serde_json::from_slice(&buf).ok()
}

/// Whether the model stored under `models_dir` runs remotely, read from its
/// manifest's config blob (the fields a cloud model and its copies carry).
fn stored_ollama_remote_in(models_dir: &Path, name: &str) -> Option<bool> {
    let manifest = read_small_json(
        &models_dir
            .join("manifests")
            .join(ollama_manifest_rel(name)?),
    )?;
    let digest = manifest.get("config")?.get("digest")?.as_str()?;
    let hex = digest.strip_prefix("sha256:")?;
    if hex.len() != 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let config = read_small_json(&models_dir.join("blobs").join(format!("sha256-{hex}")))?;
    let field = |k: &str| config.get(k).and_then(serde_json::Value::as_str);
    Some(is_remote_tag(field("remote_host"), field("remote_model")))
}

/// [`stored_ollama_remote_in`] for the daemon's own store.
fn stored_ollama_remote(name: &str) -> Option<bool> {
    stored_ollama_remote_in(&ollama_models_dir()?, name)
}

/// Whether an Ollama model runs on a remote host: a cloud tag, else what the
/// daemon's `/api/show` reports, else the stored manifest. None = unknown; a
/// caller deciding what may leave this Mac treats that as remote.
pub fn ollama_model_remote(name: &str) -> Option<bool> {
    if crate::backend_process::is_ollama_cloud_tag(name) {
        return Some(true);
    }
    ollama_show_metadata(name)
        .and_then(|m| m.remote)
        .or_else(|| stored_ollama_remote(name))
}

/// Run `cmd` for at most `limit` and return how it ended and what it printed.
fn output_within(
    cmd: &mut std::process::Command,
    limit: Duration,
) -> Result<(std::process::ExitStatus, String)> {
    use std::io::Read;
    use std::process::Stdio;

    let deadline = Instant::now() + limit;
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("could not start the program")?;

    // Read on a thread: a full pipe would keep the program from ending.
    let stdout = child.stdout.take();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut s) = stdout {
            let _ = s.read_to_string(&mut buf);
        }
        let _ = tx.send(buf);
    });

    let timed_out = || anyhow::anyhow!("timed out after {} s", limit.as_secs_f32());
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(timed_out());
            }
        }
    };
    let left = deadline.saturating_duration_since(Instant::now());
    let out = rx
        .recv_timeout(left.max(Duration::from_millis(100)))
        .map_err(|_| timed_out())?;
    Ok((status, out))
}

fn list_ollama_models_cli() -> Result<Vec<ModelEntry>> {
    let ollama = crate::backend_process::ollama_program()?;
    let (exit_status, stdout_buf) = output_within(
        std::process::Command::new(ollama).arg("list"),
        Duration::from_secs(5),
    )
    .map_err(|e| anyhow::anyhow!("ollama list: {e:#}"))?;
    if !exit_status.success() {
        return Err(anyhow::anyhow!("ollama list exited with {exit_status}"));
    }
    let mut out = Vec::new();
    for line in stdout_buf.lines().skip(1) {
        // Columns: NAME  ID  SIZE_NUM  SIZE_UNIT  MODIFIED...
        let mut parts = line.split_whitespace();
        let Some(name) = parts.next() else { continue };
        let _ = parts.next(); // ID
        let size_num: f64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
        let size_unit = parts.next().unwrap_or("B");
        let size_bytes = match size_unit {
            "GB" => (size_num * 1_000_000_000.0) as u64,
            "MB" => (size_num * 1_000_000.0) as u64,
            "KB" => (size_num * 1_000.0) as u64,
            _ => size_num as u64,
        };
        out.push(ModelEntry {
            id: name.to_string(),
            size_bytes,
            backend: "ollama".into(),
            // The CLI does not say; the stored manifest does.
            remote: stored_ollama_remote(name),
        });
    }
    Ok(out)
}

pub struct ModelLists {
    /// Models the built-in engine can load; they are in `mlx` too.
    pub native: Vec<ModelEntry>,
    pub mlx: Vec<ModelEntry>,
    pub ollama: Vec<ModelEntry>,
    pub mlx_error: Option<String>,
    pub ollama_error: Option<String>,
}

/// Authoritative, backend-reported model facts. All fields optional:
/// the caller falls back to the name heuristic for anything we couldn't learn.
#[derive(Serialize, Clone, Default)]
pub struct ModelMetadata {
    /// True context window in tokens (Ollama `/api/show` arch context_length,
    /// or HF `config.json` `max_position_embeddings`), or None if unknown.
    pub context_length: Option<u64>,
    /// The most tokens the model itself can hold, when a model file sets a
    /// smaller `context_length`.
    pub max_context: Option<u64>,
    /// Ollama and MLX only: the model can think before it answers.
    pub thinks: Option<bool>,
    /// Ollama and MLX only: the thinking levels the model offers, weakest first
    /// ("off" when it lists that too); empty when it can only think or not.
    pub thinking_levels: Vec<String>,
    /// Ollama and MLX only: the level the model uses by itself.
    pub thinking_default: Option<String>,
    /// Whether the model accepts images, when the backend declares it
    /// (Ollama capabilities array contains "vision", or the HF config has a
    /// vision sub-config / multimodal model_type). None = couldn't determine.
    pub vision: Option<bool>,
    /// Ollama only: whether the model runs on a remote host (Ollama cloud).
    /// None = could not tell.
    pub remote: Option<bool>,
    /// Which authority answered: "ollama", "mlx-config", "native-config",
    /// or "none". Diagnostic only.
    pub source: String,
}

/// Resolve a model's real context length + vision capability from the backend
/// itself rather than a name regex. `backend` is "ollama", "mlx", or
/// "native". Best-effort: returns `Default` (all-None) when nothing is knowable
/// so the frontend keeps its heuristic. Never errors — an unreachable daemon or
/// missing config just yields None.
pub fn model_metadata(model: &str, backend: &str) -> ModelMetadata {
    match backend {
        "ollama" => ollama_show_metadata(model).unwrap_or_else(|| {
            // Daemon not reachable: the stored manifest still says where it runs.
            let remote = if crate::backend_process::is_ollama_cloud_tag(model) {
                Some(true)
            } else {
                stored_ollama_remote(model)
            };
            ModelMetadata {
                remote,
                source: if remote.is_some() {
                    "ollama-manifest".into()
                } else {
                    String::new()
                },
                ..ModelMetadata::default()
            }
        }),
        "mlx" => hf_config_metadata(model)
            .map(|mut m| {
                m.source = "mlx-config".into();
                if let Some(template) = chat_template(model) {
                    let (levels, default) = template_thinking(&template);
                    m.thinks = Some(!levels.is_empty());
                    m.thinking_levels = levels;
                    m.thinking_default = default;
                }
                m
            })
            .unwrap_or_default(),
        "native" => hf_config_metadata(model)
            .map(|mut m| {
                m.source = "native-config".into();
                m
            })
            .unwrap_or_default(),
        _ => ModelMetadata::default(),
    }
}

/// Query Ollama's `/api/show` for the authoritative context length + vision
/// capability of one model. The arch-prefixed `<arch>.context_length` key in
/// `model_info` is the architectural window; a Modelfile `num_ctx` parameter
/// (if present) is what the model is actually RUN with, so it wins. The
/// top-level `capabilities` array carries "vision" for multimodal models.
fn thinking_choices(said: &serde_json::Value) -> (Vec<String>, Option<String>) {
    let level = |v: &serde_json::Value| match v {
        serde_json::Value::Bool(false) => Some("off".to_string()),
        v => v.as_str().map(str::to_string),
    };
    let levels = said
        .get("values")
        .and_then(|v| v.as_array())
        .map(|v| v.iter().filter_map(level).collect())
        .unwrap_or_default();
    (levels, said.get("default").and_then(level))
}

/// Make sure Ollama has not kept `model` loaded with a window smaller than
/// `tokens` (or, with `exact`, another one): its MLX runner keeps the window it
/// was started with, whatever a request asks for. Unloads such a copy, which
/// waits for the answers it is still writing, so the next request loads the
/// model as it needs it.
pub fn ollama_fit_window(model: &str, tokens: u64, exact: bool) -> Result<()> {
    fit_window_at(
        OLLAMA_API_BASE,
        model,
        tokens,
        exact,
        std::time::Duration::from_secs(120),
    )
}

fn fit_window_at(
    base: &str,
    model: &str,
    tokens: u64,
    exact: bool,
    patience: std::time::Duration,
) -> Result<()> {
    use std::time::{Duration, Instant};
    #[derive(serde::Deserialize)]
    struct Loaded {
        #[serde(default)]
        name: String,
        #[serde(default)]
        context_length: u64,
    }
    #[derive(serde::Deserialize)]
    struct Running {
        #[serde(default)]
        models: Vec<Loaded>,
    }

    let client = crate::net::loopback_blocking_client_builder()
        .timeout(Duration::from_secs(5))
        .build()?;
    let window = || -> Result<Option<u64>> {
        let resp = client
            .get(format!("{base}/api/ps"))
            .send()?
            .error_for_status()?;
        let running: Running = crate::net::read_json_capped_blocking(resp, OLLAMA_MAX_BODY)?;
        let tagged = |name: &str| match name.rsplit('/').next() {
            Some(last) if !last.contains(':') => format!("{name}:latest"),
            _ => name.to_string(),
        };
        Ok(running
            .models
            .iter()
            .find(|m| tagged(&m.name) == tagged(model))
            .map(|m| m.context_length)
            // An older Ollama does not say.
            .filter(|n| *n > 0))
    };
    let misfit = |n: u64| n < tokens || (exact && n != tokens);
    if !window()?.is_some_and(misfit) {
        return Ok(());
    }
    client
        .post(format!("{base}/api/generate"))
        .json(&serde_json::json!({ "model": model, "keep_alive": 0 }))
        .send()?
        .error_for_status()?;
    let started = Instant::now();
    while window()?.is_some_and(misfit) {
        if started.elapsed() > patience {
            anyhow::bail!("Ollama is still using {model} with another context size");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn ollama_show_metadata(model: &str) -> Option<ModelMetadata> {
    #[derive(serde::Deserialize)]
    struct ShowResponse {
        #[serde(default)]
        model_info: serde_json::Map<String, serde_json::Value>,
        #[serde(default)]
        parameters: Option<String>,
        #[serde(default)]
        capabilities: Option<Vec<String>>,
        #[serde(default)]
        remote_host: Option<String>,
        #[serde(default)]
        remote_model: Option<String>,
        #[serde(default)]
        thinking: Option<serde_json::Value>,
    }

    let client = crate::net::loopback_blocking_client_builder()
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let resp = client
        .post(format!("{OLLAMA_API_BASE}/api/show"))
        .json(&serde_json::json!({ "name": model }))
        .send()
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed: ShowResponse = crate::net::read_json_capped_blocking(resp, OLLAMA_MAX_BODY).ok()?;

    // Context: prefer the Modelfile `num_ctx` (the active window), else the
    // architectural `*.context_length`.
    let mut context_length: Option<u64> = None;
    if let Some(params) = parsed.parameters.as_deref() {
        for line in params.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("num_ctx") {
                if let Ok(n) = rest.trim().parse::<u64>() {
                    if n > 0 {
                        context_length = Some(n);
                    }
                }
            }
        }
    }
    let max_context = parsed
        .model_info
        .iter()
        .filter(|(k, _)| k.ends_with(".context_length"))
        .find_map(|(_, v)| v.as_u64().filter(|n| *n > 0));
    let context_length = context_length.or(max_context);

    let thinks = parsed
        .capabilities
        .as_ref()
        .map(|caps| caps.iter().any(|c| c.eq_ignore_ascii_case("thinking")));
    let (thinking_levels, thinking_default) = parsed
        .thinking
        .as_ref()
        .map(thinking_choices)
        .unwrap_or_default();
    let vision = parsed
        .capabilities
        .map(|caps| caps.iter().any(|c| c.eq_ignore_ascii_case("vision")));

    let remote = crate::backend_process::is_ollama_cloud_tag(model)
        || is_remote_tag(
            parsed.remote_host.as_deref(),
            parsed.remote_model.as_deref(),
        );
    Some(ModelMetadata {
        context_length,
        max_context,
        thinks,
        thinking_levels,
        thinking_default,
        vision,
        remote: Some(remote),
        source: "ollama".into(),
    })
}

/// The thinking levels a chat template takes, weakest first, and the one it
/// uses by itself. Templates have no list of them, but name each where they
/// check `reasoning_effort`; "off" is there when `enable_thinking` is.
fn template_thinking(template: &str) -> (Vec<String>, Option<String>) {
    const EFFORTS: [&str; 6] = ["minimal", "low", "medium", "high", "xhigh", "max"];
    let quoted = |text: &str, word: &str| {
        text.contains(&format!("'{word}'")) || text.contains(&format!("\"{word}\""))
    };
    let lines: Vec<&str> = template
        .lines()
        .filter(|l| l.contains("reasoning_effort"))
        .collect();
    let mut levels: Vec<String> = EFFORTS
        .into_iter()
        .filter(|e| lines.iter().any(|l| quoted(l, e)))
        .map(Into::into)
        .collect();
    let default = lines.iter().find_map(|l| {
        let (_, after) = l
            .split_once(" else ")
            .or_else(|| l.split_once("default("))?;
        let word = after.trim_start().get(1..)?.split(['\'', '"']).next()?;
        levels.iter().find(|e| *e == word).cloned()
    });
    // One name alone is only what the template falls back to.
    if levels.len() < 2 {
        levels.clear();
    }
    if template.contains("enable_thinking") {
        levels.insert(0, "off".into());
    }
    (levels, default)
}

/// The chat template of a cached HF repo.
fn chat_template(repo_id: &str) -> Option<String> {
    let snapshot = hf_model_dir(repo_id)?;
    let read = |name| crate::util::read_capped(&snapshot.join(name), crate::util::MODEL_JSON_CAP);
    if let Ok(template) = read("chat_template.jinja") {
        return String::from_utf8(template).ok();
    }
    let config: serde_json::Value =
        serde_json::from_slice(&read("tokenizer_config.json").ok()?).ok()?;
    config.get("chat_template")?.as_str().map(Into::into)
}

/// Read an MLX/native model's `config.json` from the HF hub cache and extract
/// the real context window + a vision hint. `max_position_embeddings` is the
/// canonical context field; a `vision_config` sub-object or a multimodal
/// `model_type` flags vision support. Returns None when the model isn't a
/// cached HF repo (e.g. a bare GGUF path) or has no readable config.
fn hf_config_metadata(repo_id: &str) -> Option<ModelMetadata> {
    let config = read_hf_config(repo_id)?;
    Some(metadata_from_hf_config(&config))
}

/// Pure transform: derive context length + vision from a parsed HF
/// `config.json` object. Split out from the fs read so it's unit-testable.
fn metadata_from_hf_config(config: &serde_json::Map<String, serde_json::Value>) -> ModelMetadata {
    // Context: `max_position_embeddings` at the top level, or nested under a
    // `text_config` for multimodal models (their language tower holds it).
    let context_length = config
        .get("max_position_embeddings")
        .and_then(serde_json::Value::as_u64)
        .or_else(|| {
            config
                .get("text_config")
                .and_then(|t| t.get("max_position_embeddings"))
                .and_then(serde_json::Value::as_u64)
        })
        .filter(|n| *n > 0);

    // Vision: a `vision_config` sub-object, or a model_type / architectures
    // entry that names a known multimodal family.
    let has_vision_config = config.get("vision_config").is_some();
    let model_type = config
        .get("model_type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let arch_str = config
        .get("architectures")
        .and_then(serde_json::Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(serde_json::Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
                .to_ascii_lowercase()
        })
        .unwrap_or_default();
    let multimodal_marker = ["vl", "vision", "llava", "image", "multimodal"]
        .iter()
        .any(|m| model_type.contains(m) || arch_str.contains(m));
    // We report a definite boolean because we actually parsed a real config:
    // a positive signal => true, otherwise false (so a text model's image
    // button is correctly hidden rather than left to the name heuristic).
    let vision = Some(has_vision_config || multimodal_marker);

    ModelMetadata {
        context_length,
        max_context: context_length,
        vision,
        source: String::new(), // set by caller (mlx-config / native-config)
        ..ModelMetadata::default()
    }
}

/// Folder of one repo inside the HF hub cache.
fn hf_repo_dir(hub: &Path, repo_id: &str) -> PathBuf {
    hub.join(format!("models--{}", repo_id.replace('/', "--")))
}

/// The snapshot the Hugging Face libraries load for `repo_id`: the revision
/// `refs/main` names. None when the repo is not cached.
pub(crate) fn hf_snapshot_dir(hub: &Path, repo_id: &str) -> Option<PathBuf> {
    let repo = hf_repo_dir(hub, repo_id);
    let rev = crate::util::read_capped(&repo.join("refs/main"), 1024).ok()?;
    let rev = String::from_utf8(rev).ok()?;
    let rev = rev.trim();
    if rev.is_empty() || !rev.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(repo.join("snapshots").join(rev)).filter(|d| d.is_dir())
}

/// The most recently modified snapshot, for a cache without a usable
/// `refs/main`.
fn newest_snapshot(hub: &Path, repo_id: &str) -> Option<PathBuf> {
    std::fs::read_dir(hf_repo_dir(hub, repo_id).join("snapshots"))
        .ok()?
        .flatten()
        .filter(|e| e.path().is_dir())
        .max_by_key(|e| {
            e.metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH)
        })
        .map(|e| e.path())
}

/// The snapshot of a cached HF repo that would be loaded.
fn hf_model_dir(repo_id: &str) -> Option<PathBuf> {
    // Reject anything that isn't a clean org/name HF repo so we never build a
    // traversal path from a hostile id (defense in depth — ids are validated
    // upstream, but this fn is reachable from the metadata command).
    if repo_id.is_empty() || repo_id.contains("..") || repo_id.contains('\0') {
        return None;
    }
    let parts: Vec<&str> = repo_id.split('/').collect();
    if parts.len() != 2 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let hub = hf_hub_dir();
    hf_snapshot_dir(&hub, repo_id).or_else(|| newest_snapshot(&hub, repo_id))
}

/// Locate and parse a cached HF repo's `config.json`, from the revision that
/// would be loaded. Returns the parsed JSON object, or None if the repo/config
/// isn't present.
fn read_hf_config(repo_id: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    let config_path = hf_model_dir(repo_id)?.join("config.json");
    // Read within the cap the start checks use; a larger file gives no metadata.
    let bytes = crate::util::read_capped(&config_path, crate::util::MODEL_JSON_CAP).ok()?;
    match serde_json::from_slice::<serde_json::Value>(&bytes) {
        Ok(serde_json::Value::Object(map)) => Some(map),
        _ => None,
    }
}

pub fn delete_mlx_model(repo_id: &str) -> Result<()> {
    if repo_id.is_empty() || repo_id.contains("..") || repo_id.contains('\0') {
        return Err(anyhow::anyhow!("invalid repo id"));
    }
    // Validate org/name shape (HF repo)
    let parts: Vec<&str> = repo_id.split('/').collect();
    if parts.len() != 2 || parts.iter().any(|p| p.is_empty()) {
        return Err(anyhow::anyhow!("repo id must be org/name"));
    }
    let hub = hf_hub_dir();
    let canon_hub = std::fs::canonicalize(&hub).context("HF hub directory not accessible")?;
    let encoded = format!("models--{}", repo_id.replace('/', "--"));
    let target = canon_hub.join(&encoded);
    // Canonicalize the target itself and re-check containment to defeat any
    // symlink in the encoded path.
    let canon_target =
        std::fs::canonicalize(&target).map_err(|e| anyhow::anyhow!("model dir not found: {e}"))?;
    if !canon_target.starts_with(&canon_hub) {
        return Err(anyhow::anyhow!("model path escapes hub root"));
    }
    let shared = shared_blobs(&canon_target);
    std::fs::remove_dir_all(&canon_target).context("failed to remove model directory")?;
    DIR_SIZE_CACHE.lock().remove(&target);
    remove_unused_blobs(&canon_hub, &shared);
    Ok(())
}

/// The files of the cache-wide store that a repo folder's blobs link to. Newer
/// Hugging Face libraries keep weights there, once for all repos:
/// `hub/blobs/<first two characters>/<hash>`.
fn shared_blobs(repo: &Path) -> HashSet<PathBuf> {
    let Some(store) = repo
        .parent()
        .and_then(|hub| std::fs::canonicalize(hub.join("blobs")).ok())
    else {
        return HashSet::new();
    };
    let Ok(entries) = std::fs::read_dir(repo.join("blobs")) else {
        return HashSet::new();
    };
    entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_symlink()))
        .filter_map(|e| std::fs::canonicalize(e.path()).ok())
        .filter(|p| p.is_file() && p.parent().and_then(Path::parent) == Some(&store))
        .collect()
}

/// Remove those of `blobs` that no repo in the cache links to any more. Each is
/// locked the way the Hugging Face libraries do, so a download that is about to
/// link to one keeps it; a file that cannot be locked or checked stays.
fn remove_unused_blobs(hub: &Path, blobs: &HashSet<PathBuf>) {
    let beside = |blob: &Path, suffix: &str| {
        let mut name = blob.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    for blob in blobs {
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(beside(blob, ".lock"));
        if !lock.as_ref().is_ok_and(|l| l.try_lock().is_ok()) {
            continue;
        }
        let Ok(repos) = std::fs::read_dir(hub) else {
            return;
        };
        let used = repos
            .flatten()
            .filter(|r| r.file_name() != "blobs")
            .any(|r| shared_blobs(&r.path()).contains(blob));
        if !used && std::fs::remove_file(blob).is_ok() {
            let _ = std::fs::remove_file(beside(blob, ".refs"));
        }
    }
}

pub fn delete_ollama_model(name: &str) -> Result<()> {
    use std::process::Stdio;
    let output = std::process::Command::new(crate::backend_process::ollama_program()?)
        .arg("rm")
        // `--` end-of-options guard, matching the pull path. The name is
        // already charset-validated upstream, but this keeps `rm` symmetric
        // with `pull` so a future validator loosening can't make a
        // flag-like name injectable here.
        .arg("--")
        .arg(name)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .context("ollama not found on PATH")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow::anyhow!("ollama rm failed: {}", stderr.trim()));
    }
    Ok(())
}

pub fn list_all_models() -> Result<ModelLists> {
    let (mlx, mlx_error) = match list_mlx_models() {
        Ok(v) => (v, None),
        Err(e) => (vec![], Some(e.to_string())),
    };
    let (ollama, ollama_error) = match list_ollama_models() {
        Ok(v) => (v, None),
        Err(e) => (vec![], Some(e.to_string())),
    };
    Ok(ModelLists {
        native: native_models(&mlx),
        mlx,
        ollama,
        mlx_error,
        ollama_error,
    })
}

pub(crate) fn hf_hub_dir() -> PathBuf {
    if let Ok(p) = std::env::var("HF_HOME") {
        return PathBuf::from(p).join("hub");
    }
    dirs::home_dir()
        .unwrap_or_default()
        .join(".cache/huggingface/hub")
}

fn cached_dir_size(path: &Path) -> Result<u64> {
    // Bug (low): a model dir's top-level mtime only moves when its direct
    // entries (blobs/ snapshots/ refs/) are added/removed — NOT when HF writes
    // new/larger blobs *inside* those existing subdirs on a re-pull, a new
    // revision, or a partial download completing. Keying solely on the top-dir
    // mtime returns the stale first-seen size forever. Fold in the `blobs/`
    // mtime (where weights actually land) so the cache key advances when the
    // on-disk size really changes.
    let mtime = dir_size_cache_key(path);
    if let Some(mt) = mtime {
        let mut cache = DIR_SIZE_CACHE.lock();
        if let Some((cached_mt, size)) = cache.get(path) {
            if *cached_mt == mt {
                return Ok(*size);
            }
        }
        let size = dir_size(path).unwrap_or(0);
        cache.insert(path.to_path_buf(), (mt, size));
        Ok(size)
    } else {
        dir_size(path)
    }
}

/// Cache-invalidation key for a `models--*` dir: the max of the top-level dir
/// mtime and the `blobs/` subdir mtime. New blobs land in `blobs/`, bumping its
/// mtime even when the parent's direct entries are unchanged, so this advances
/// whenever the model's real size grows.
fn dir_size_cache_key(path: &Path) -> Option<SystemTime> {
    let top = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
    let blobs = std::fs::metadata(path.join("blobs"))
        .and_then(|m| m.modified())
        .ok();
    Some(match blobs {
        Some(b) if b > top => b,
        _ => top,
    })
}

fn dir_size(path: &Path) -> Result<u64> {
    // Symlinks are not counted: HF snapshots link into the blob store of the
    // same folder, whose files the walk counts, and links out of the folder
    // are not this model's bytes. Except those into the store all repos share.
    let mut total: u64 = shared_blobs(path)
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum();
    let mut stack = vec![path.to_path_buf()];
    // Best-effort walk (low-severity bug fix): a single unreadable entry
    // (permission error, a file/dir removed mid-walk by a concurrent HF
    // pull/GC, a broken mount) must NOT abort the whole walk via `?` and
    // collapse the model's size to 0. Skip the offending entry and keep
    // accumulating so we report a slightly-low total instead of zero.
    while let Some(p) = stack.pop() {
        let Ok(md) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if md.file_type().is_symlink() {
            continue;
        }
        if md.is_dir() {
            if let Ok(rd) = std::fs::read_dir(&p) {
                for entry in rd.flatten() {
                    stack.push(entry.path());
                }
            }
        } else {
            total += md.len();
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_that_hangs_is_stopped() {
        let sh = |script: &str| {
            let mut c = std::process::Command::new("/bin/sh");
            c.args(["-c", script]);
            c
        };
        // More than a pipe holds.
        let (status, out) = output_within(
            &mut sh("i=0; while [ $i -lt 3000 ]; do echo 'a line of the list of models'; i=$((i+1)); done; exit 3"),
            Duration::from_secs(20),
        )
        .unwrap();
        assert_eq!((status.code(), out.lines().count()), (Some(3), 3000));

        let start = Instant::now();
        let e = output_within(&mut sh("exec sleep 30"), Duration::from_millis(200)).unwrap_err();
        assert!(e.to_string().contains("timed out"), "{e}");
        // The program ended, but something it started still holds the pipe.
        assert!(output_within(&mut sh("sleep 5 & exit 0"), Duration::from_millis(200)).is_err());
        assert!(start.elapsed() < Duration::from_secs(4));
        assert!(output_within(
            &mut std::process::Command::new("/nonexistent"),
            Duration::from_secs(1)
        )
        .is_err());
    }

    /// Answers `/api/ps` with each window in turn (0 = nothing loaded) and
    /// counts the unloads.
    fn stand_in_ollama(
        windows: Vec<u64>,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let unloads = std::sync::Arc::new(AtomicUsize::new(0));
        let count = unloads.clone();
        std::thread::spawn(move || {
            let mut windows = windows.into_iter();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let body = if buf[..n].starts_with(b"GET /api/ps") {
                    match windows.next() {
                        None | Some(0) => r#"{"models":[]}"#.to_string(),
                        Some(w) => format!(
                            r#"{{"models":[{{"name":"other:latest","context_length":1}},{{"name":"m:latest","context_length":{w}}}]}}"#
                        ),
                    }
                } else {
                    count.fetch_add(1, Ordering::SeqCst);
                    "{}".to_string()
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (base, unloads)
    }

    #[test]
    fn a_model_loaded_with_too_small_a_window_is_let_go() {
        use std::sync::atomic::Ordering;
        let patience = std::time::Duration::from_millis(300);
        for (windows, exact, unloads, ok) in [
            (vec![0], false, 0, true),
            (vec![65_536], false, 0, true),
            (vec![262_144], false, 0, true),
            (vec![262_144, 262_144, 0], true, 1, true),
            (vec![8_192, 8_192, 0], false, 1, true),
            // Loaded again at the right size by another request.
            (vec![8_192, 65_536], false, 1, true),
            (vec![8_192; 50], false, 1, false),
        ] {
            let case = format!("{windows:?} exact {exact}");
            let (base, count) = stand_in_ollama(windows);
            let done = fit_window_at(&base, "m", 65_536, exact, patience);
            assert_eq!(done.is_ok(), ok, "{case}: {done:?}");
            assert_eq!(count.load(Ordering::SeqCst), unloads, "{case}");
        }
    }

    #[test]
    fn thinking_choices_are_read_as_ollama_gives_them() {
        let read = |v| thinking_choices(&v);
        assert_eq!(
            read(serde_json::json!({"values": [false, "low", "max"], "default": "max"})),
            (
                vec!["off".into(), "low".into(), "max".into()],
                Some("max".into())
            )
        );
        assert_eq!(read(serde_json::json!(true)), (vec![], None));
    }

    #[test]
    fn a_snapshot_link_to_a_blob_is_not_counted_twice() {
        let dir = tempfile::tempdir().unwrap();
        let (blobs, snap) = (dir.path().join("blobs"), dir.path().join("snapshots/rev"));
        std::fs::create_dir_all(&blobs).unwrap();
        std::fs::create_dir_all(&snap).unwrap();
        std::fs::write(blobs.join("h"), [0u8; 100]).unwrap();
        std::os::unix::fs::symlink(blobs.join("h"), snap.join("model.safetensors")).unwrap();
        assert_eq!(dir_size(dir.path()).unwrap(), 100);
    }

    /// A repo folder whose weights are in the store all repos share.
    fn repo_with_shared_blob(hub: &Path, name: &str, hash: &str) -> PathBuf {
        let (repo, store) = (hub.join(name), hub.join("blobs").join(&hash[..2]));
        std::fs::create_dir_all(repo.join("blobs")).unwrap();
        std::fs::create_dir_all(repo.join("snapshots/rev")).unwrap();
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(store.join(hash), [0u8; 100]).unwrap();
        std::fs::write(store.join(format!("{hash}.refs")), "x").unwrap();
        std::os::unix::fs::symlink(
            format!("../../blobs/{}/{hash}", &hash[..2]),
            repo.join("blobs/etag"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            "../../blobs/etag",
            repo.join("snapshots/rev/model.safetensors"),
        )
        .unwrap();
        std::fs::write(repo.join("blobs/small"), [0u8; 7]).unwrap();
        repo
    }

    #[test]
    fn weights_in_the_shared_store_count_and_go_with_their_last_model() {
        let hub = tempfile::tempdir().unwrap();
        let hub = std::fs::canonicalize(hub.path()).unwrap();
        let a = repo_with_shared_blob(&hub, "models--a--one", "aa11");
        let b = repo_with_shared_blob(&hub, "models--b--two", "aa11");
        let c = repo_with_shared_blob(&hub, "models--c--three", "bb22");
        // Not a file of the store, so never one to remove.
        let elsewhere = hub.join("mine.bin");
        std::fs::write(&elsewhere, "keep").unwrap();
        std::os::unix::fs::symlink(&elsewhere, a.join("blobs/other")).unwrap();
        assert_eq!(dir_size(&a).unwrap(), 107);

        let shared = hub.join("blobs/aa/aa11");
        let gone = |repo: &Path| {
            let blobs = shared_blobs(repo);
            std::fs::remove_dir_all(repo).unwrap();
            remove_unused_blobs(&hub, &blobs);
        };
        gone(&a);
        assert!(shared.exists(), "the other model still uses it");
        gone(&b);
        assert!(!shared.exists() && !hub.join("blobs/aa/aa11.refs").exists());
        assert!(elsewhere.exists() && hub.join("blobs/bb/bb22").exists());

        // A download holds the file.
        let lock = std::fs::File::create(hub.join("blobs/bb/bb22.lock")).unwrap();
        lock.lock().unwrap();
        gone(&c);
        assert!(hub.join("blobs/bb/bb22").exists());
    }

    #[test]
    fn the_thinking_levels_of_a_chat_template() {
        let read = |t: &str| {
            let (levels, default) = template_thinking(t);
            (levels.join(" "), default.unwrap_or_default())
        };
        let both = "{%- if reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}\n\
             {%- set effort = reasoning_effort if reasoning_effort is not none else 'high' -%}\n\
             {%- if enable_thinking -%}";
        assert_eq!(read(both), ("off low high xhigh".into(), "high".into()));
        let always = "{%- set reasoning_effort = reasoning_effort | default('xhigh', true) -%}\n\
             {{- 'Unsupported reasoning_effort' }}\n\
             {%- set reasoning_effort_map = {'low': 8, 'medium': 32, 'high': 256, 'xhigh': 512} -%}";
        assert_eq!(
            read(always),
            ("low medium high xhigh".into(), "xhigh".into())
        );
        let switch = "{%- if enable_thinking is defined and enable_thinking is false %}";
        assert_eq!(read(switch), ("off".into(), String::new()));
        let one = "{%- set reasoning_effort = \"medium\" %}";
        assert_eq!(read(one), (String::new(), String::new()));
        assert_eq!(
            read("{{ messages }} 'high'"),
            (String::new(), String::new())
        );
    }

    #[test]
    fn delete_mlx_rejects_invalid_repo_ids() {
        for bad in [
            "",
            "noslash",
            "..",
            "../escape",
            "org/../name",
            "org/name/extra",
            "/absolute/path",
            "org/name\0",
        ] {
            let r = delete_mlx_model(bad);
            assert!(r.is_err(), "expected rejection for {bad:?}");
        }
    }

    #[test]
    fn delete_mlx_rejects_traversal_attempts() {
        // Even if the hub dir exists, these should fail validation before fs ops.
        for malicious in ["..//..//etc", "a/..", ".."] {
            assert!(delete_mlx_model(malicious).is_err());
        }
    }

    fn obj(v: serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
        match v {
            serde_json::Value::Object(m) => m,
            _ => panic!("expected object"),
        }
    }

    #[test]
    fn hf_config_reads_context_and_vision() {
        // Plain text model: context from max_position_embeddings, no vision.
        let m = metadata_from_hf_config(&obj(serde_json::json!({
            "model_type": "llama",
            "max_position_embeddings": 131072,
            "architectures": ["LlamaForCausalLM"],
        })));
        assert_eq!(m.context_length, Some(131072));
        assert_eq!(m.vision, Some(false));

        // Multimodal via vision_config sub-object → vision true; context can
        // live under text_config.
        let mm = metadata_from_hf_config(&obj(serde_json::json!({
            "model_type": "qwen2_vl",
            "vision_config": { "depth": 32 },
            "text_config": { "max_position_embeddings": 32768 },
        })));
        assert_eq!(mm.context_length, Some(32768));
        assert_eq!(mm.vision, Some(true));

        // Vision flagged purely by model_type marker.
        let llava = metadata_from_hf_config(&obj(serde_json::json!({
            "model_type": "llava",
            "max_position_embeddings": 4096,
        })));
        assert_eq!(llava.vision, Some(true));
    }

    #[test]
    fn hf_config_zero_context_is_none() {
        // A 0 / missing window must report None, never a budget of 0.
        let z = metadata_from_hf_config(&obj(serde_json::json!({
            "model_type": "phi3",
            "max_position_embeddings": 0,
        })));
        assert_eq!(z.context_length, None);
        let empty = metadata_from_hf_config(&obj(serde_json::json!({})));
        assert_eq!(empty.context_length, None);
        assert_eq!(empty.vision, Some(false));
    }

    /// A downloaded model `org/<name>` in `hub` with this config.
    fn cached_model(hub: &Path, name: &str, config: serde_json::Value, files: &[&str]) {
        let repo = hub.join(format!("models--org--{name}"));
        let snap = repo.join("snapshots/abc123");
        std::fs::create_dir_all(&snap).unwrap();
        std::fs::create_dir_all(repo.join("refs")).unwrap();
        std::fs::write(repo.join("refs/main"), "abc123").unwrap();
        std::fs::write(snap.join("config.json"), config.to_string()).unwrap();
        for f in files {
            std::fs::write(snap.join(f), b"{}").unwrap();
        }
    }

    #[test]
    fn the_built_in_engine_lists_only_models_it_can_load() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = tmp.path();
        let qwen = || serde_json::json!({ "architectures": ["Qwen2ForCausalLM"] });
        let whole = ["tokenizer.json", "model.safetensors"];
        cached_model(hub, "good", qwen(), &whole);
        assert!(native_loadable(hub, "org/good"));

        // Still downloading, or without the tokenizer file the engine reads.
        cached_model(hub, "partial", qwen(), &["tokenizer.json"]);
        assert!(!native_loadable(hub, "org/partial"));
        cached_model(
            hub,
            "no-tokenizer",
            qwen(),
            &["vocab.json", "model.safetensors"],
        );
        assert!(!native_loadable(hub, "org/no-tokenizer"));

        // An MLX model, and other quantized ones.
        for key in ["quantization", "quantization_config"] {
            let mut config = qwen();
            config[key] = serde_json::json!({ "bits": 4, "group_size": 64 });
            cached_model(hub, key, config, &whole);
            assert!(!native_loadable(hub, &format!("org/{key}")), "{key}");
        }

        // A type the engine does not know, and a config without one.
        let other = serde_json::json!({ "architectures": ["BertModel"] });
        cached_model(hub, "other", other, &whole);
        assert!(!native_loadable(hub, "org/other"));
        cached_model(hub, "untyped", serde_json::json!({}), &whole);
        assert!(!native_loadable(hub, "org/untyped"));
        assert!(!native_loadable(hub, "org/missing"));
    }

    #[test]
    fn read_hf_config_rejects_bad_repo_ids() {
        // Traversal / non-repo ids must never build an fs path.
        for bad in [
            "",
            "noslash",
            "..",
            "../escape",
            "org/../name",
            "org/name\0",
        ] {
            assert!(read_hf_config(bad).is_none(), "should reject {bad:?}");
        }
    }

    #[test]
    fn model_metadata_unknown_backend_is_empty() {
        let m = model_metadata("whatever", "openrouter");
        assert_eq!(m.context_length, None);
        assert_eq!(m.vision, None);
        assert_eq!(m.source, "");
    }

    #[test]
    fn remote_tag_detection_uses_daemon_fields() {
        assert!(is_remote_tag(Some("https://ollama.com:443"), None));
        assert!(is_remote_tag(None, Some("gpt-oss:120b")));
        assert!(!is_remote_tag(None, None));
        assert!(!is_remote_tag(Some(""), Some("  ")));
    }

    #[test]
    fn entries_report_remote_only_when_known() {
        let unknown = ModelEntry {
            id: "llama3.1:8b".into(),
            size_bytes: 1,
            backend: "ollama".into(),
            remote: None,
        };
        let v = serde_json::to_value(&unknown).unwrap();
        assert!(v.get("remote").is_none());
        let local = ModelEntry {
            remote: Some(false),
            ..unknown.clone()
        };
        assert_eq!(serde_json::to_value(&local).unwrap()["remote"], false);
        let cloud = ModelEntry {
            remote: Some(true),
            ..unknown
        };
        assert_eq!(serde_json::to_value(&cloud).unwrap()["remote"], true);
    }

    #[test]
    fn manifest_paths_follow_the_daemon_layout() {
        let p = |n: &str| ollama_manifest_rel(n).map(|p| p.to_string_lossy().into_owned());
        assert_eq!(
            p("gpt").as_deref(),
            Some("registry.ollama.ai/library/gpt/latest")
        );
        assert_eq!(
            p("Coder:7B").as_deref(),
            Some("registry.ollama.ai/library/coder/7b")
        );
        assert_eq!(
            p("me/coder:v1").as_deref(),
            Some("registry.ollama.ai/me/coder/v1")
        );
        assert_eq!(
            p("hf.co:443/org/m:q4").as_deref(),
            Some("hf.co:443/org/m/q4")
        );
        for bad in [
            "", "/abs", "../x", "a/../b", "a/b/c/d", "a b", "x:", ".hidden", "a\\b",
        ] {
            assert!(ollama_manifest_rel(bad).is_none(), "{bad:?}");
        }
    }

    /// A store laid out like the daemon's, with one model whose config says `config`.
    fn store_with(name_rel: &str, config: &serde_json::Value) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let hex = "ab".repeat(32);
        let manifest = dir.path().join("manifests").join(name_rel);
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(
            &manifest,
            serde_json::json!({ "config": { "digest": format!("sha256:{hex}") } }).to_string(),
        )
        .unwrap();
        std::fs::create_dir_all(dir.path().join("blobs")).unwrap();
        std::fs::write(
            dir.path().join("blobs").join(format!("sha256-{hex}")),
            config.to_string(),
        )
        .unwrap();
        dir
    }

    #[test]
    fn stored_manifest_marks_a_renamed_cloud_copy_remote() {
        let dir = store_with(
            "registry.ollama.ai/library/gpt/latest",
            &serde_json::json!({
                "model_format": "",
                "remote_host": "https://ollama.com:443",
                "remote_model": "gpt-oss:120b"
            }),
        );
        assert_eq!(stored_ollama_remote_in(dir.path(), "gpt"), Some(true));
        assert_eq!(
            stored_ollama_remote_in(dir.path(), "gpt:latest"),
            Some(true)
        );
        assert_eq!(stored_ollama_remote_in(dir.path(), "other"), None);
    }

    #[test]
    fn stored_manifest_of_a_local_model_reads_local() {
        let dir = store_with(
            "registry.ollama.ai/library/llama3/8b",
            &serde_json::json!({ "model_format": "gguf", "model_family": "llama" }),
        );
        assert_eq!(
            stored_ollama_remote_in(dir.path(), "llama3:8b"),
            Some(false)
        );
    }

    #[test]
    fn a_broken_or_oversized_store_is_unknown() {
        let dir = store_with(
            "registry.ollama.ai/library/m/latest",
            &serde_json::json!({}),
        );
        let hex = "ab".repeat(32);
        let blob = dir.path().join("blobs").join(format!("sha256-{hex}"));
        std::fs::write(&blob, vec![b' '; (OLLAMA_STORED_JSON_MAX + 1) as usize]).unwrap();
        assert_eq!(stored_ollama_remote_in(dir.path(), "m"), None);
        std::fs::write(&blob, b"not json").unwrap();
        assert_eq!(stored_ollama_remote_in(dir.path(), "m"), None);
    }
}
