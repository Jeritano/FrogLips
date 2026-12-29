//! Model management: discovery, pulls/deletes, native inference, GGUF files.

use once_cell::sync::Lazy;
use tauri::{Emitter, Manager};

use super::{blocking, map_err, validate_hf_repo, validate_ollama_name, NativeHandle};
use crate::models::ModelEntry;
use crate::{gguf, models, native_inference, ollama_library};

/// Large models take hours on a slow connection. This only ends a download
/// that is stuck for good; the user can stop one at any time.
const PULL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

/// Serializes `native_load_model` calls. The heavy `NativeRuntime::load`
/// (a ~10 s `load_model_from_hf`) runs OUTSIDE the `NativeHandle` state
/// lock so reads of the current model stay responsive during a load.
/// But that left a window where two concurrent `native_load_model`
/// calls (a UI click racing an agent-loop dispatch) both ran the full
/// load and then both stored — the first `Arc<NativeRuntime>` dropped
/// the instant the second overwrote it, wasting a multi-GiB GPU load
/// and briefly doubling resident weights. This gate makes loads
/// strictly serial; a second caller waits, then sees the now-current
/// model and short-circuits. Audit HIGH (2026-05-28).
static NATIVE_LOAD_GATE: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

#[derive(serde::Serialize)]
pub struct AllModels {
    native: Vec<ModelEntry>,
    mlx: Vec<ModelEntry>,
    ollama: Vec<ModelEntry>,
    mlx_error: Option<String>,
    ollama_error: Option<String>,
}

#[tauri::command]
pub async fn list_all_models() -> Result<AllModels, String> {
    blocking(|| {
        let lists = models::list_all_models()?;
        Ok(AllModels {
            native: lists.native,
            mlx: lists.mlx,
            ollama: lists.ollama,
            mlx_error: lists.mlx_error,
            ollama_error: lists.ollama_error,
        })
    })
    .await
}

/// Authoritative per-model facts (item 2): real context window + vision
/// capability sourced from the backend itself (Ollama `/api/show`, or the
/// MLX/native HF `config.json`) instead of a name regex. Best-effort — fields
/// are `None` when unknowable, and the frontend keeps its name heuristic as
/// the fallback. `backend` is "ollama" | "mlx" | "native".
#[tauri::command]
pub async fn model_metadata(
    model: String,
    backend: String,
) -> Result<models::ModelMetadata, String> {
    // L34: validate the renderer-supplied id up front like the sibling commands
    // (read_hf_config self-defends against ../NUL, but keep defense-in-depth
    // parity so this command can't silently drift).
    match backend.as_str() {
        "custom" | crate::custom_backend::OPENROUTER_ID => {
            return Ok(crate::custom_backend::reported_metadata(&model, &backend).await);
        }
        "ollama" => validate_ollama_name(&model)?,
        _ => validate_hf_repo(&model)?,
    }
    blocking(move || Ok(models::model_metadata(&model, &backend))).await
}

/// See [`models::ollama_fit_window`].
#[tauri::command]
pub async fn ollama_fit_window(model: String, tokens: u64, exact: bool) -> Result<(), String> {
    validate_ollama_name(&model)?;
    blocking(move || models::ollama_fit_window(&model, tokens, exact)).await
}

#[tauri::command]
pub async fn delete_ollama_model(name: String) -> Result<(), String> {
    validate_ollama_name(&name)?;
    blocking(move || models::delete_ollama_model(&name)).await
}

#[tauri::command]
pub async fn delete_mlx_model(repo_id: String) -> Result<(), String> {
    validate_hf_repo(&repo_id)?;
    blocking(move || models::delete_mlx_model(&repo_id)).await
}

/// Cap on stdout/stderr buffered from a model-pull child. The CLIs emit
/// progress to stderr for up to 30 minutes — `.output()` would buffer all of
/// it in memory unbounded; this caps it.
const PULL_OUTPUT_CAP: usize = 64 * 1024;

/// Append `chunk`, keeping only the last `cap` bytes: the error comes last.
fn keep_tail(buf: &mut Vec<u8>, chunk: &[u8], cap: usize) {
    buf.extend_from_slice(chunk);
    if buf.len() > cap {
        buf.drain(..buf.len() - cap);
    }
}

/// Run `cmd` to completion, draining stdout+stderr each capped at
/// `PULL_OUTPUT_CAP` bytes so a chatty/long-running pull cannot OOM the app.
/// Returns `(success, stderr_text)`.
async fn run_capped_pull(mut cmd: tokio::process::Command) -> Result<(bool, String), String> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("{e:#}"))?;

    // Reads to the end, so the child never meets a closed pipe.
    async fn drain<R: tokio::io::AsyncRead + Unpin>(mut r: R, cap: usize) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        while let Ok(n) = r.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            keep_tail(&mut buf, &chunk[..n], cap);
        }
        buf
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_fut = async {
        match stdout {
            Some(s) => drain(s, PULL_OUTPUT_CAP).await,
            None => Vec::new(),
        }
    };
    let err_fut = async {
        match stderr {
            Some(s) => drain(s, PULL_OUTPUT_CAP).await,
            None => Vec::new(),
        }
    };
    let (_out, err) = tokio::join!(out_fut, err_fut);
    let status = child.wait().await.map_err(|e| format!("{e:#}"))?;
    let cleaned = strip_ansi_and_progress(&String::from_utf8_lossy(&err));
    Ok((status.success(), cleaned))
}

/// Strip ANSI/VT100 escape sequences and carriage-return-driven in-place
/// redraws out of a CLI's captured output. The Ollama and HuggingFace pull
/// CLIs render progress bars with cursor hide/show (`ESC [ ? 25 l`), DEC
/// private-mode toggles (`ESC [ ? 2026 l`), and `\r`-based row rewrites; if
/// they reach the frontend untouched the user sees a wall of mojibake like
/// `[?25l[?2026l pulling manifest [?25h`. Keep only the last `\r`-delimited
/// segment per line so we surface the "final" progress state and trim out
/// the noise.
fn strip_ansi_and_progress(input: &str) -> String {
    // Drop everything from CSI introducer to a final byte in 0x40-0x7E.
    let csi = regex::Regex::new(r"\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]")
        .expect("static CSI regex compiles");
    // Lone ESC, OSC sequences (BEL- or ST-terminated), and other C1 controls.
    let osc =
        regex::Regex::new(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)").expect("static OSC regex compiles");
    let stripped = csi.replace_all(input, "");
    let stripped = osc.replace_all(&stripped, "").to_string();

    // Collapse progress frames to ONE line per logical step.
    //
    // `\r` collapse alone isn't enough: when its stdout is a pipe (not a
    // TTY), `ollama pull` emits each progress tick as a fresh `\n` line
    // rather than a `\r` in-place rewrite — and sometimes runs several
    // "pulling manifest <spinner>" + "pulling <digest>: NN%" frames onto
    // a SINGLE physical line with no separator at all. Left unmerged the
    // user sees a multi-hundred-line wall of near-identical frames
    // (audit 2026-05-29).
    //
    // Strategy: first split the blob on the progress-frame boundary
    // marker "pulling " so run-together frames become separate units,
    // then keep only the LAST frame per logical key:
    //   * `pulling <hex-digest>` frames key on the digest → the final
    //     `…: 100%` (or last-seen %) wins, in first-seen order.
    //   * everything else (manifest spinner, "verifying", "writing
    //     manifest", "success") keys on its trimmed text → de-duped.
    let normalized = stripped
        .replace('\r', "\n")
        // Insert a newline before each "pulling " so concatenated frames
        // split apart. The leading marker itself is preserved.
        .replace("pulling ", "\npulling ");

    let digest_re = regex::Regex::new(r"^pulling ([0-9a-f]{8,})").expect("digest regex compiles");
    // Ordered de-dup: remember insertion order of keys, map key → latest line.
    let mut order: Vec<String> = Vec::new();
    let mut latest: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for raw in normalized.split('\n') {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let key = if let Some(c) = digest_re.captures(line) {
            // All frames for one layer share the digest key → final wins.
            format!("digest:{}", &c[1])
        } else {
            line.to_string()
        };
        if !latest.contains_key(&key) {
            order.push(key.clone());
        }
        latest.insert(key, line.to_string());
    }
    order
        .iter()
        .filter_map(|k| latest.get(k))
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod strip_tests {
    use super::strip_ansi_and_progress;

    #[test]
    fn strips_ollama_progress_garbage() {
        let raw = "\x1b[?25l\x1b[?2026l\x1b[2026hpulling manifest \r\x1b[K\
                   \x1b[2026hpulling 4c27e0f5b5ad: 50%\r\x1b[K\
                   \x1b[2026hpulling 4c27e0f5b5ad: 100%\n\x1b[?25h";
        let clean = strip_ansi_and_progress(raw);
        assert!(!clean.contains('\x1b'), "still has ESC: {clean:?}");
        assert!(
            clean.contains("pulling 4c27e0f5b5ad: 100%"),
            "lost final line: {clean:?}"
        );
        assert!(!clean.contains("50%"), "kept superseded frame: {clean:?}");
    }

    #[test]
    fn collapses_run_together_progress_frames() {
        // Non-TTY ollama pull jams many frames onto one line with no
        // separator (the 2026-05-29 wall-of-text bug). All frames for one
        // layer must collapse to the final %.
        let raw = "pulling manifest pulling manifest \
                   pulling 4c27e0f5b5ad: 62% 6.0 GB/9.6 GB \
                   pulling 4c27e0f5b5ad: 63% 6.1 GB/9.6 GB \
                   pulling 4c27e0f5b5ad: 100% 9.6 GB/9.6 GB";
        let clean = strip_ansi_and_progress(raw);
        // Exactly one digest frame survives, and it's the final %.
        let digest_frames = clean
            .lines()
            .filter(|l| l.starts_with("pulling 4c27e0f5b5ad"))
            .count();
        assert_eq!(digest_frames, 1, "expected one collapsed frame: {clean:?}");
        assert!(clean.contains("100%"), "lost final %: {clean:?}");
        assert!(
            !clean.contains("62%") && !clean.contains("63%"),
            "kept superseded: {clean:?}"
        );
        // The manifest spinner de-dups to a single line too.
        let manifest = clean
            .lines()
            .filter(|l| l.trim() == "pulling manifest")
            .count();
        assert!(manifest <= 1, "manifest not de-duped: {clean:?}");
    }

    #[test]
    fn preserves_multiple_distinct_layers() {
        // A real multi-layer pull: each distinct digest keeps its own
        // final frame, in first-seen order.
        let raw = "pulling aaaaaaaa1111: 100% pulling bbbbbbbb2222: 50% \
                   pulling bbbbbbbb2222: 100% pulling manifest success";
        let clean = strip_ansi_and_progress(raw);
        assert!(clean.contains("aaaaaaaa1111: 100%"), "{clean:?}");
        assert!(clean.contains("bbbbbbbb2222: 100%"), "{clean:?}");
        assert!(!clean.contains("50%"), "{clean:?}");
        assert!(clean.contains("success"), "{clean:?}");
    }

    #[test]
    fn pull_progress_reads_as_plain_text() {
        for (frame, shown) in [
            (
                "pulling 542b86d51bcb:  42% ▕███████   ▏ 284 MB/674 MB   97 MB/s      3spulling manifest",
                "42% · 284 MB/674 MB · 97 MB/s · 3s left",
            ),
            (
                "pulling 6a0746a1ec1a:   0% ▕   ▏ 1.2 MB/ 4.7 GB",
                "0% · 1.2 MB",
            ),
            (
                "pulling abc: 7% ▕█ ▏ 1.2 GB/14 GB  110 MB/s   1m56s",
                "7% · 1.2 GB/14 GB · 110 MB/s · 1m56s left",
            ),
            ("pulling manifest \u{280B}", "pulling manifest"),
            ("verifying sha256 digest", "verifying sha256 digest"),
        ] {
            assert_eq!(super::pull_status(frame), shown);
        }
    }
}

/// Live progress for an `ollama pull`, emitted on `app` as
/// `ollama-pull-progress`. `percent` is parsed from the CLI's `NN%` frame
/// when present; `status` is what [`pull_status`] makes of the frame.
#[derive(Debug, serde::Serialize, Clone)]
pub struct OllamaPullProgress {
    pub name: String,
    pub status: String,
    pub percent: Option<u8>,
}

// ANSI/VT100 strip regexes for the live-progress hot path. Compiled once
// (the frame parser runs many times a second) rather than per call like
// `strip_ansi_and_progress`.
static ANSI_CSI_RE: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(r"\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]").expect("CSI regex compiles")
});
static ANSI_OSC_RE: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)").expect("OSC regex compiles")
});
static PULL_PERCENT_RE: Lazy<regex::Regex> =
    Lazy::new(|| regex::Regex::new(r"(\d{1,3})%").expect("percent regex compiles"));

/// Strip CSI + OSC escape sequences out of a single progress frame.
fn strip_ansi_codes(s: &str) -> String {
    let s = ANSI_CSI_RE.replace_all(s, "");
    ANSI_OSC_RE.replace_all(&s, "").into_owned()
}

/// Parse the first `NN%` token in a cleaned frame, clamped to 0–100.
fn parse_pull_percent(line: &str) -> Option<u8> {
    PULL_PERCENT_RE
        .captures(line)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u16>().ok())
        .map(|p| p.min(100) as u8)
}

static PULL_FRAME_RE: Lazy<regex::Regex> = Lazy::new(|| {
    regex::Regex::new(
        r"^pulling \w+:\s*(\d{1,3}%)\s*▕[^▏]*▏\s*([\d.]+ [KMGT]?B(?:/[\d.]+ [KMGT]?B)?)(?:\s+([\d.]+ [KMGT]?B/s))?(?:\s+((?:\d+[hms])+))?",
    )
    .expect("pull frame regex compiles")
});

/// The text shown for one cleaned frame of `ollama pull`: a line with a drawn
/// bar becomes `42% · 284 MB/674 MB · 97 MB/s · 3s left`, without the start of
/// the next redraw that can be stuck to its end.
fn pull_status(line: &str) -> String {
    let Some(c) = PULL_FRAME_RE.captures(line) else {
        return line
            .trim_end_matches(|c: char| ('\u{2800}'..='\u{28FF}').contains(&c) || c == ' ')
            .to_string();
    };
    let part = |i: usize| c.get(i).map(|m| m.as_str().to_string());
    [part(1), part(2), part(3), part(4).map(|t| t + " left")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ")
}

/// Clean one raw frame and emit it as `ollama-pull-progress`. Emits on any
/// percent change, else throttles to ~10 Hz so the speed/ETA tail can still
/// update without flooding the IPC channel.
fn emit_pull_frame(
    app: &tauri::AppHandle,
    name: &str,
    raw_frame: &str,
    last_percent: &mut Option<u8>,
    last_emit: &mut std::time::Instant,
) {
    let clean = strip_ansi_codes(raw_frame);
    let line = clean.trim();
    if line.is_empty() {
        return;
    }
    let percent = parse_pull_percent(line);
    // Every redraw repeats the parts that are done; they would make the bar jump.
    if percent == Some(100) {
        return;
    }
    let percent_changed = percent != *last_percent;
    if !percent_changed && last_emit.elapsed() < std::time::Duration::from_millis(100) {
        return;
    }
    *last_percent = percent;
    *last_emit = std::time::Instant::now();
    let _ = app.emit(
        "ollama-pull-progress",
        OllamaPullProgress {
            name: name.to_string(),
            status: pull_status(line),
            percent,
        },
    );
}

#[tauri::command]
pub async fn pull_ollama_model(app: tauri::AppHandle, name: String) -> Result<String, String> {
    validate_ollama_name(&name)?;
    // Downloads wait while the proxy choice is unknown.
    crate::net::check_not_held()?;
    // The service does the download: it must be one with the proxy in effect.
    // Without one running, `ollama pull` could open another that has none.
    crate::backend_process::ensure_ollama_service().await?;
    // Cloud models (`<name>:cloud`) aren't a local download — Ollama serves
    // them remotely and the pull only resolves once the user is signed in to
    // ollama.com. If the first pull fails with an auth error, run
    // `ollama signin` (opens the browser, waits for the user to authenticate)
    // and retry once — so the whole flow happens through the Pull button with
    // no terminal commands.
    let is_cloud = crate::backend_process::is_ollama_cloud_tag(&name);
    match run_ollama_pull_once(&app, &name).await {
        Ok((true, _)) => Ok(format!("Pulled {name}")),
        Ok((false, stderr)) => {
            if is_cloud && is_ollama_auth_error(&stderr) {
                // Stop has to end the wait for the browser sign-in too.
                crate::download_registry::stoppable(&name, run_ollama_signin()).await?;
                match run_ollama_pull_once(&app, &name).await {
                    Ok((true, _)) => Ok(format!("Pulled {name}")),
                    Ok((false, e)) => Err(e),
                    Err(e) => Err(e),
                }
            } else {
                Err(stderr)
            }
        }
        Err(e) => Err(e),
    }
}

/// One `ollama pull <name>` attempt with the standard time limit, streaming
/// live progress to the frontend as `ollama-pull-progress` events.
async fn run_ollama_pull_once(
    app: &tauri::AppHandle,
    name: &str,
) -> Result<(bool, String), String> {
    let mut cmd = tokio::process::Command::new(
        crate::backend_process::ollama_program().map_err(|e| e.to_string())?,
    );
    cmd.arg("pull").arg("--").arg(name);
    let pull = crate::download_registry::stoppable(name, run_streaming_pull(app, name, cmd));
    match tokio::time::timeout(PULL_TIMEOUT, pull).await {
        Ok(r) => r,
        Err(_) => Err(format!(
            "pull timed out after {} hours",
            PULL_TIMEOUT.as_secs() / 3600
        )),
    }
}

/// Run `ollama pull` to completion, streaming stderr live: split into frames
/// on `\r`/`\n`, strip ANSI per frame, parse the percent, and emit
/// `ollama-pull-progress`. stdout is drained (capped) concurrently so a full
/// pipe can't deadlock the child. Returns `(success, cleaned_stderr)`; the
/// cleaned stderr is only surfaced on failure.
async fn run_streaming_pull(
    app: &tauri::AppHandle,
    name: &str,
    mut cmd: tokio::process::Command,
) -> Result<(bool, String), String> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("{e:#}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // Defensive: drain stdout. `ollama pull` writes progress to stderr, but
    // an unread full stdout pipe would block the child.
    let out_fut = async move {
        if let Some(mut s) = stdout {
            let _ = tokio::io::copy(&mut s, &mut tokio::io::sink()).await;
        }
    };

    // Live stderr parser → progress events; keep a capped tail for errors.
    let err_fut = async {
        let mut tail: Vec<u8> = Vec::new();
        let mut frame = String::new();
        let mut last_percent: Option<u8> = None;
        // Start "in the past" so the very first frame always emits.
        let mut last_emit = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(1))
            .unwrap_or_else(std::time::Instant::now);
        if let Some(mut s) = stderr {
            let mut chunk = [0u8; 4096];
            loop {
                let n = match s.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                keep_tail(&mut tail, &chunk[..n], PULL_OUTPUT_CAP);
                for ch in String::from_utf8_lossy(&chunk[..n]).chars() {
                    if ch == '\r' || ch == '\n' {
                        emit_pull_frame(app, name, &frame, &mut last_percent, &mut last_emit);
                        frame.clear();
                    } else {
                        frame.push(ch);
                    }
                }
            }
            emit_pull_frame(app, name, &frame, &mut last_percent, &mut last_emit);
        }
        String::from_utf8_lossy(&tail).into_owned()
    };

    let (_out, raw_err) = tokio::join!(out_fut, err_fut);
    let status = child.wait().await.map_err(|e| format!("{e:#}"))?;
    let cleaned = strip_ansi_and_progress(&raw_err);
    Ok((status.success(), cleaned))
}

/// True if an `ollama pull` failure looks like "you're not signed in".
fn is_ollama_auth_error(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    [
        "sign in",
        "signin",
        "sign-in",
        "log in",
        "login",
        "unauthorized",
        "authenticat",
        "not authenticated",
        "401",
        "ollama.com/connect",
        "requires an ollama account",
    ]
    .iter()
    .any(|m| s.contains(m))
}

/// Run `ollama signin` — opens the browser and blocks until the user
/// completes authentication (or a 5-minute timeout). Idempotent: if already
/// signed in, Ollama reports it and exits cleanly.
async fn run_ollama_signin() -> Result<(), String> {
    const SIGNIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);
    let mut cmd = tokio::process::Command::new(
        crate::backend_process::ollama_program().map_err(|e| e.to_string())?,
    );
    cmd.arg("signin").kill_on_drop(true);
    match tokio::time::timeout(SIGNIN_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => Ok(()),
        Ok(Ok(out)) => {
            let msg = String::from_utf8_lossy(&out.stderr);
            let msg = msg.trim();
            Err(if msg.is_empty() {
                "ollama signin failed".to_string()
            } else {
                format!("ollama signin: {msg}")
            })
        }
        Ok(Err(e)) => Err(format!("could not launch ollama signin: {e}")),
        Err(_) => Err(
            "sign-in not completed within 5 minutes — finish the login in your browser, then retry"
                .to_string(),
        ),
    }
}

/// Download whatever is missing of `repo_id`, so it can be loaded without the
/// network. Does nothing when the files are here, or while another download of
/// the same repo runs (starting the model reports that one).
pub(super) async fn complete_hf_download(repo_id: &str) -> Result<(), String> {
    validate_hf_repo(repo_id)?;
    if crate::download_registry::is_active(repo_id)
        || crate::mlx_server::looks_complete(&models::hf_hub_dir(), repo_id)
    {
        return Ok(());
    }
    crate::diagnostics::info(
        "models",
        &format!("\"{repo_id}\" is not fully downloaded; downloading it before loading"),
    );
    pull_hf_model(repo_id.to_string())
        .await
        .map(|_| ())
        .map_err(|e| {
            format!("\"{repo_id}\" is not fully downloaded, and downloading it failed: {e}")
        })
}

/// Environment for the external `hf` downloader: the app's own cache folder,
/// and its egress proxy if one is set. The optional native transfer engines do
/// not follow proxy settings, so they stay off while a proxy is in use.
fn hf_download_env(cmd: &mut tokio::process::Command) {
    cmd.env("HF_HUB_CACHE", models::hf_hub_dir());
    let proxy = crate::net::proxy_env();
    if !proxy.is_empty() {
        cmd.env("HF_HUB_DISABLE_XET", "1")
            .env_remove("HF_HUB_ENABLE_HF_TRANSFER")
            .envs(proxy);
    }
}

#[tauri::command]
pub async fn pull_hf_model(repo_id: String) -> Result<String, String> {
    validate_hf_repo(&repo_id)?;
    // Downloads wait while the proxy choice is unknown.
    crate::net::check_not_held()?;
    // Single-flight: mark this repo as downloading and hold the guard for the
    // whole pull. Refuse if a download is already in flight for it — a second
    // concurrent downloader races the same `.incomplete` blobs and corrupts the
    // partial download. The guard clears the marker on return/drop (incl. the
    // kill_on_drop timeout path), so `start_server` can load once we finish.
    let _dl = crate::download_registry::begin(&repo_id)
        .ok_or_else(|| format!("{repo_id} is already downloading"))?;
    let home = dirs::home_dir().unwrap_or_default();
    // Absolute paths only, each checked like every program the app starts.
    let candidates: Vec<(std::path::PathBuf, &str)> = [
        crate::programs::find("hf"),
        crate::programs::find("huggingface-cli"),
    ]
    .into_iter()
    .flatten()
    .map(|bin| (bin, "download"))
    .collect();
    let mut last_err: Option<String> = None;
    for (bin, sub) in candidates {
        if !crate::programs::trusted(&bin) {
            continue;
        }
        // kill_on_drop: if the timeout fires and we drop the future, the
        // child download is also killed instead of leaking and burning
        // bandwidth. Output is drained capped (the CLI streams MBs of
        // progress to stderr) so a long pull cannot buffer unbounded.
        let mut cmd = tokio::process::Command::new(&bin);
        cmd.arg(sub).arg("--").arg(&repo_id);
        hf_download_env(&mut cmd);
        let pull = crate::download_registry::stoppable(&repo_id, run_capped_pull(cmd));
        match tokio::time::timeout(PULL_TIMEOUT, pull).await {
            Ok(Ok((success, stderr))) => {
                if success && !stderr.contains(HF_CLI_REMOVED) {
                    return Ok(format!("Downloaded {repo_id}"));
                }
                note_pull_error(&mut last_err, stderr);
            }
            Ok(Err(e)) if e == crate::download_registry::STOPPED => return Err(e),
            Ok(Err(e)) => {
                last_err = Some(e);
            }
            Err(_) => {
                return Err(format!(
                    "pull timed out after {} hours",
                    PULL_TIMEOUT.as_secs() / 3600
                ));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| {
        crate::programs::not_found_message(
            "hf",
            Some(&home.join(".venvs/mlx/bin/hf")),
            "Install it with: ~/.venvs/mlx/bin/pip install -U huggingface_hub",
        )
    }))
}

/// What the old `huggingface-cli` prints instead of downloading.
const HF_CLI_REMOVED: &str = "deprecated and no longer works";

/// Record why a downloader failed. The old command's notice, or silence, does
/// not replace the reason an earlier one gave.
fn note_pull_error(last: &mut Option<String>, stderr: String) {
    if last.is_some() && (stderr.trim().is_empty() || stderr.contains(HF_CLI_REMOVED)) {
        return;
    }
    *last = Some(if stderr.contains("socksio") {
        "the Hugging Face downloader cannot use your SOCKS proxy yet. \
         Install its support with: ~/.venvs/mlx/bin/pip install socksio"
            .into()
    } else {
        stderr
    });
}

/// True while a HuggingFace pull is in flight for `repo_id`. The frontend uses
/// this to refuse auto-starting a model that is still downloading (which would
/// spawn a second, racing downloader). The Rust side enforces the same gate in
/// `backend_process::start`, so this is a UX nicety, not the security boundary.
#[tauri::command]
pub fn model_download_active(repo_id: String) -> bool {
    crate::download_registry::is_active(&repo_id)
}

/// Stop a running model download: the Ollama name, the Hugging Face repo, or
/// `repo/file` for a single GGUF file.
#[tauri::command]
pub fn stop_download(id: String) -> bool {
    crate::download_registry::stop(&id)
}

/// One page of ollama.com's model search.
#[tauri::command]
pub async fn ollama_search(
    query: ollama_library::OllamaQuery,
) -> Result<ollama_library::OllamaPage, String> {
    ollama_library::search(query).await
}

/// Every downloadable version of an Ollama model.
#[tauri::command]
pub async fn ollama_tags(model: String) -> Result<Vec<ollama_library::OllamaTag>, String> {
    ollama_library::tags(&model).await
}

/* ── Native inference (alpha; behind `--features native-inference`) ───── */

#[tauri::command]
pub async fn native_supported() -> bool {
    native_inference::native_enabled()
}

/// Where the native engine reads `model_id` from: the downloaded files, which
/// needs no network. Its own downloader ignores the egress proxy and the
/// outbound hold, so the repo id is only a fallback when no proxy is set,
/// outbound is not held, and no download of it is in flight. Every native load
/// goes through here.
pub(crate) async fn native_model_source(model_id: &str) -> Result<String, String> {
    validate_hf_repo(model_id)?;
    let complete = complete_hf_download(model_id).await;
    let files = models::hf_snapshot_dir(&models::hf_hub_dir(), model_id);
    pick_native_source(
        model_id,
        complete,
        files,
        crate::download_registry::is_active(model_id),
        crate::net::outbound_hold(),
        crate::net::proxy_enabled(),
    )
}

/// The choice behind [`native_model_source`]. `complete` is the result of
/// finishing the download, `files` the snapshot folder if there is one,
/// `downloading` whether a pull of it is in flight, `held` why outbound is
/// held, if it is.
fn pick_native_source(
    model_id: &str,
    complete: Result<(), String>,
    files: Option<std::path::PathBuf>,
    downloading: bool,
    held: Option<String>,
    proxy: bool,
) -> Result<String, String> {
    if downloading {
        // Its files are partial, and the engine's own downloader would race
        // the pull for the rest.
        return Err(format!(
            "\"{model_id}\" is still downloading — wait for the pull to finish, then press Start"
        ));
    }
    if let (Ok(()), Some(dir)) = (&complete, files) {
        return Ok(dir.to_string_lossy().into_owned());
    }
    // Anything else makes the engine fetch the model itself.
    if let Some(reason) = held {
        return Err(reason);
    }
    match complete {
        Err(e) if proxy => Err(e),
        Ok(()) if proxy => Err(format!(
            "the downloaded files of \"{model_id}\" could not be found — download it again"
        )),
        _ => Ok(model_id.to_string()),
    }
}

#[tauri::command]
pub async fn native_load_model(
    model_id: String,
    state: tauri::State<'_, NativeHandle>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if !native_inference::native_enabled() {
        return Err(
            "native inference not compiled in (rebuild with --features native-inference)".into(),
        );
    }
    // Sec audit round 7: validate the renderer-supplied repo id like every
    // sibling model command (pull_hf_model / native_download_gguf). hf-hub
    // neutralizes path separators downstream, but the inconsistency was a real
    // gap — reject metachars/traversal up front rather than rely on the dep.
    validate_hf_repo(&model_id)?;
    // Serialize loads (HIGH 2026-05-28). Held across the whole load so a
    // second concurrent caller waits here rather than kicking off a
    // duplicate multi-GiB load.
    let _load_gate = NATIVE_LOAD_GATE.lock().await;

    // Dedup: if the requested model is already resident (a prior load
    // that we were queued behind just finished it, or it was never
    // unloaded), skip the reload entirely and re-broadcast `loaded`.
    {
        let g = state.lock().await;
        if g.as_ref()
            .map(|rt| rt.model_id() == model_id)
            .unwrap_or(false)
        {
            let _ = app.emit("native-loaded", &model_id);
            return Ok(());
        }
    }

    let _ = app.emit("native-loading", &model_id);
    let loaded = match native_model_source(&model_id).await {
        Ok(source) => native_inference::NativeRuntime::load_from(model_id.clone(), source).await,
        Err(e) => Err(anyhow::anyhow!(e)),
    };
    let rt = match loaded {
        Ok(rt) => rt,
        Err(e) => {
            // Emit `native-error` so the frontend's loading spinner stops.
            // Previously `native-loading` was emitted but no terminating
            // event fired on failure — the UI sat in 'Loading' forever
            // and a subsequent retry that succeeded confused the state
            // machine because both `native-loading` (old) and
            // `native-loaded` (new) were in flight.
            let msg = e.to_string();
            let _ = app.emit(
                "native-error",
                serde_json::json!({ "model": model_id, "error": msg }),
            );
            return Err(msg);
        }
    };
    // Store under the state lock, then DROP the guard before emitting so
    // a frontend listener reacting to `native-loaded` reads a settled
    // state, never the in-flight guard (ghost-state race, audit MED).
    {
        let mut g = state.lock().await;
        *g = Some(rt);
    }
    let _ = app.emit("native-loaded", &model_id);
    Ok(())
}

#[tauri::command]
pub async fn native_unload_model(state: tauri::State<'_, NativeHandle>) -> Result<(), String> {
    let mut g = state.lock().await;
    *g = None;
    Ok(())
}

#[tauri::command]
pub async fn native_current_model(
    state: tauri::State<'_, NativeHandle>,
) -> Result<Option<String>, String> {
    let g = state.lock().await;
    Ok(g.as_ref().map(|r| r.model_id().to_string()))
}

#[derive(serde::Deserialize)]
pub struct NativeChatArgs {
    op_id: String,
    messages: Vec<NativeMsg>,
    temperature: Option<f64>,
    top_p: Option<f64>,
    max_tokens: Option<usize>,
    /// OpenAI-style tool definitions for agent mode. When non-empty the
    /// tool-calling path runs and any calls are emitted via `native-toolcalls`.
    #[serde(default)]
    tools: Vec<serde_json::Value>,
}

#[derive(serde::Deserialize)]
struct NativeMsg {
    role: String,
    content: String,
    /// Tool calls on an assistant turn (agent mode); forwarded verbatim so
    /// the model sees its own prior calls.
    #[serde(default)]
    tool_calls: Option<serde_json::Value>,
    /// Id linking a `tool` result back to its request (agent mode).
    #[serde(default)]
    tool_call_id: Option<String>,
    /// Display name of a `tool` result's tool (agent mode).
    #[serde(default)]
    name: Option<String>,
}

#[tauri::command]
pub async fn native_chat_stream(
    args: NativeChatArgs,
    state: tauri::State<'_, NativeHandle>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    use native_inference::NativeBackend;

    let rt_opt = state.lock().await.clone();
    let rt = rt_opt.ok_or("no model loaded — call native_load_model first")?;
    let op_id = args.op_id.clone();
    let app_for_chunks = app.clone();
    let on_chunk = move |chunk: String| {
        let _ = app_for_chunks.emit(&format!("native-chunk:{op_id}"), chunk);
    };
    let opts = native_inference::SamplingOpts {
        temperature: args.temperature,
        top_p: args.top_p,
        max_tokens: args.max_tokens,
    };
    // Register a cancel token so `native_cancel(op_id)` can stop the stream
    // mid-flight (otherwise the model runs to max_tokens after a user Stop /
    // navigate-away). RAII guard releases the registry entry on every exit
    // path INCLUDING a panic. (2026-05-30)
    let cancel_guard = crate::stream_cancel::CancelGuard::new(&args.op_id);
    let cancel = cancel_guard.token();
    let outcome: Result<String, String> = if args.tools.is_empty() {
        let msgs: Vec<(String, String)> = args
            .messages
            .into_iter()
            .map(|m| (m.role, m.content))
            .collect();
        match rt
            .chat_stream(msgs, opts, Box::new(on_chunk), cancel.clone())
            .await
        {
            Ok(final_text) => {
                let _ = app.emit(&format!("native-done:{}", args.op_id), &final_text);
                Ok(final_text)
            }
            Err(e) => Err(format!("{e:#}")),
        }
    } else {
        // Agent mode: forward OpenAI-style messages so tool_calls / tool
        // results round-trip through the model's chat template.
        let json_msgs: Vec<serde_json::Value> = args
            .messages
            .into_iter()
            .map(|m| {
                let mut obj = serde_json::Map::new();
                obj.insert("role".into(), serde_json::Value::String(m.role));
                obj.insert("content".into(), serde_json::Value::String(m.content));
                if let Some(tc) = m.tool_calls {
                    obj.insert("tool_calls".into(), tc);
                }
                if let Some(id) = m.tool_call_id {
                    obj.insert("tool_call_id".into(), serde_json::Value::String(id));
                }
                if let Some(name) = m.name {
                    obj.insert("name".into(), serde_json::Value::String(name));
                }
                serde_json::Value::Object(obj)
            })
            .collect();
        match NativeBackend::chat_stream_tools(
            &rt,
            json_msgs,
            args.tools,
            opts,
            Box::new(on_chunk),
            cancel.clone(),
        )
        .await
        {
            Ok(turn) => {
                let _ = app.emit(
                    &format!("native-toolcalls:{}", args.op_id),
                    &turn.tool_calls,
                );
                let _ = app.emit(&format!("native-done:{}", args.op_id), &turn.content);
                Ok(turn.content)
            }
            Err(e) => Err(format!("{e:#}")),
        }
    };
    drop(cancel_guard); // explicit: releases the registry entry
    outcome
}

/// Cancel an in-flight native chat stream by its `op_id`. Best-effort: returns
/// `true` if a stream was actually pending. The stream loop races this token
/// via `tokio::select!` and returns its partial output promptly. (2026-05-30)
#[tauri::command]
pub fn native_cancel(op_id: String) -> bool {
    crate::stream_cancel::cancel(&op_id)
}

/* ── GGUF file picker (Phase 3 of cross-platform Native rollout) ───────── */

/// Resolve the app's data dir via the Tauri 2 `path()` API. Centralized so
/// the three gguf commands all agree on the parent dir.
fn app_data_dir_for(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir lookup failed: {e}"))
}

#[tauri::command]
pub async fn native_download_gguf(
    repo: String,
    filename: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    // Surface validation errors before kicking off the download so the UI
    // can show a snappy inline error instead of waiting on a network round
    // trip just to fail.
    gguf::validate_repo(&repo).map_err(map_err)?;
    gguf::local_name(&filename).map_err(map_err)?;
    let app_data = app_data_dir_for(&app)?;
    let id = format!("{repo}/{filename}");
    let path = crate::download_registry::stoppable(&id, async {
        gguf::download(app.clone(), app_data, repo, filename)
            .await
            .map_err(map_err)
    })
    .await?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn native_list_gguf_files(app: tauri::AppHandle) -> Result<Vec<gguf::GgufFile>, String> {
    let app_data = app_data_dir_for(&app)?;
    blocking(move || gguf::list_files(&app_data)).await
}

#[tauri::command]
pub async fn native_delete_gguf(
    repo: String,
    filename: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    gguf::validate_repo(&repo).map_err(map_err)?;
    gguf::validate_filename(&filename).map_err(map_err)?;
    let app_data = app_data_dir_for(&app)?;
    blocking(move || gguf::delete_file(&app_data, &repo, &filename)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[tokio::test]
    async fn the_native_engine_never_fetches_a_model_that_is_still_downloading() {
        // No proxy and no hold: the repo-id fallback would download it again.
        crate::net::set_proxy(None);
        let repo = "froglips-test/native-still-downloading";
        let _pull = crate::download_registry::begin(repo).unwrap();
        let err = native_model_source(repo).await.unwrap_err();
        assert!(err.contains("still downloading"), "{err}");
    }

    #[tokio::test]
    async fn the_native_engine_waits_with_everything_else_while_outbound_is_held() {
        crate::net::set_proxy(None);
        crate::net::hold_outbound("settings could not be read");
        let err = native_model_source("froglips-test/native-held")
            .await
            .unwrap_err();
        crate::net::resume_outbound();
        assert!(err.starts_with("settings could not be read"), "{err}");
    }

    #[test]
    fn the_native_engine_reads_downloaded_files_and_fetches_only_when_nothing_is_in_the_way() {
        let dir = Some(PathBuf::from("/hub/models--a--b/snapshots/abc"));
        let held = || Some("held".to_string());
        let failed = || Err("download failed".to_string());
        // Downloaded files are read with or without a proxy, even while held.
        for (h, proxy) in [(None, false), (None, true), (held(), true)] {
            let got = pick_native_source("a/b", Ok(()), dir.clone(), false, h, proxy);
            assert_eq!(got.as_deref(), Ok("/hub/models--a--b/snapshots/abc"));
        }
        // A pull in flight leaves partial files: never read or fetched.
        let got = pick_native_source("a/b", Ok(()), dir.clone(), true, None, false);
        assert!(got.unwrap_err().contains("still downloading"));
        // A hold stops the engine's own download, whatever the proxy says.
        for complete in [Ok(()), failed()] {
            for proxy in [false, true] {
                let got = pick_native_source("a/b", complete.clone(), None, false, held(), proxy);
                assert_eq!(got, Err("held".to_string()));
            }
        }
        // Behind a proxy the reason it could not be downloaded is shown.
        let got = pick_native_source("a/b", failed(), None, false, None, true);
        assert_eq!(got, Err("download failed".to_string()));
        let got = pick_native_source("a/b", Ok(()), None, false, None, true);
        assert!(got.unwrap_err().contains("could not be found"));
        // With no proxy and no hold the engine may fetch it itself.
        for complete in [Ok(()), failed()] {
            let got = pick_native_source("a/b", complete, None, false, None, false);
            assert_eq!(got.as_deref(), Ok("a/b"));
        }
    }

    #[test]
    fn the_old_downloader_notice_does_not_replace_the_real_reason() {
        let notice = format!("huggingface-cli is {HF_CLI_REMOVED}.");
        let mut last = None;
        note_pull_error(&mut last, "403: gated repo".into());
        note_pull_error(&mut last, notice.clone());
        assert_eq!(last.as_deref(), Some("403: gated repo"));
        // With no other downloader, the notice is the reason.
        let mut last = None;
        note_pull_error(&mut last, notice.clone());
        assert_eq!(last, Some(notice));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_chatty_downloader_keeps_its_last_error_and_is_not_cut_off() {
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(
            "i=0; while [ $i -lt 3000 ]; do echo progress-line-of-some-length-$i >&2 || exit 9; \
             i=$((i+1)); done; echo 'Error: disk full' >&2; exit 1",
        );
        let (ok, err) = run_capped_pull(cmd).await.unwrap();
        assert!(!ok);
        assert!(
            err.ends_with("Error: disk full"),
            "{}",
            &err[err.len() - 80..]
        );
    }
}
