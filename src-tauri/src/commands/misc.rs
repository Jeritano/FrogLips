//! Miscellaneous commands: external links, settings, setup wizard, quick
//! prompt, and multi-window (detached conversation) management.

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use super::map_err;
use crate::{quick_prompt, settings};

#[tauri::command]
pub fn open_external(url: String, app: tauri::AppHandle) -> Result<(), String> {
    if url.len() > 2048 {
        return Err("url too long".into());
    }
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http(s) urls allowed".into());
    }
    // Must be a well-formed URL with a host. We no longer allowlist specific
    // hosts: opening a link in the user's *external* browser is the same
    // capability any anchor tag has, and the app now surfaces legitimate
    // outbound links from many sources (HF/Civitai/Ollama model pages,
    // ModelScope, inference.sh, MCP registry listings + each server's own
    // homepage). The scheme is restricted to http(s) above, and the opener
    // uses LaunchServices (no shell) so there's no argv-injection surface.
    let parsed = url::Url::parse(&url).map_err(map_err)?;
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err("url has no host".into());
    }
    app.opener().open_url(&url, None::<&str>).map_err(map_err)
}

/// Live host-machine facts (RAM / core counts / CPU brand) read from sysctl.
/// Drives hardware-aware model sizing in the picker + onboarding so a model
/// that won't fit is flagged BEFORE the user loads it. macOS-only: shells out
/// to `/usr/sbin/sysctl` (always present) rather than pulling a `libc` dep.
#[derive(serde::Serialize)]
pub struct SystemInfo {
    /// Physical RAM in GiB (decimal, e.g. 18.0).
    pub total_ram_gb: f64,
    pub physical_cores: u32,
    /// Performance ("P") cores; falls back to `physical_cores` on Intel where
    /// the perflevel key is absent.
    pub performance_cores: u32,
    pub cpu_brand: String,
    /// `iogpu.wired_limit_mb` — 0 means the macOS default (~75% of RAM is the
    /// Metal working-set cap). Read-only here; raising it needs sudo.
    pub wired_limit_mb: u64,
}

/// Memory-pressure snapshot for the header chip (inference wave D). ONE
/// sysctl spawn for both keys; level: 1=normal 2=warn 4=critical.
#[tauri::command]
pub async fn ram_pressure() -> Result<(u32, f64), String> {
    crate::commands::blocking(|| -> anyhow::Result<(u32, f64)> {
        let out = std::process::Command::new("/usr/sbin/sysctl")
            .args(["-n", "kern.memorystatus_vm_pressure_level", "hw.memsize"])
            .output()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut lines = text.lines();
        let level: u32 = lines
            .next()
            .and_then(|l| l.trim().parse().ok())
            .unwrap_or(1);
        let memsize: f64 = lines
            .next()
            .and_then(|l| l.trim().parse().ok())
            .unwrap_or(0.0);
        Ok((level, memsize / 1024.0 / 1024.0 / 1024.0))
    })
    .await
}

#[tauri::command]
pub async fn system_info() -> Result<SystemInfo, String> {
    crate::commands::blocking(|| -> anyhow::Result<SystemInfo> {
        fn sysctl(key: &str) -> Option<String> {
            std::process::Command::new("/usr/sbin/sysctl")
                .arg("-n")
                .arg(key)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
        }
        let memsize: u64 = sysctl("hw.memsize")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let total_ram_gb = (memsize as f64) / 1024.0 / 1024.0 / 1024.0;
        let physical_cores: u32 = sysctl("hw.physicalcpu")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        // perflevel0 = P-cores (Apple Silicon); absent on Intel → use physical.
        let performance_cores: u32 = sysctl("hw.perflevel0.physicalcpu")
            .and_then(|s| s.parse().ok())
            .unwrap_or(physical_cores);
        let cpu_brand =
            sysctl("machdep.cpu.brand_string").unwrap_or_else(|| "Apple Silicon".into());
        let wired_limit_mb: u64 = sysctl("iogpu.wired_limit_mb")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Ok(SystemInfo {
            total_ram_gb,
            physical_cores,
            performance_cores,
            cpu_brand,
            wired_limit_mb,
        })
    })
    .await
}

/// Return the local crash log (last ~64 KB), or an empty string if none.
/// The log lives at `~/.local-llm-app/crash.log` and never leaves the device.
#[tauri::command]
pub fn read_crash_log() -> String {
    crate::crash_log::read_log()
}

/// Reveal the log/data directory (`~/.local-llm-app`, home of `app.log`,
/// `crash.log`, `diag.log` and the DB) in Finder. Uses the opener plugin's
/// LaunchServices path (no shell), same trust boundary as `open_external`. The
/// directory is derived from `logging::log_path()` — never from caller input —
/// so there's no path-injection surface. Returns an error if the log dir can't
/// be resolved (no home directory).
#[tauri::command]
pub fn reveal_log_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = crate::logging::log_path()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .ok_or("log directory unavailable")?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(map_err)
}

/// Show a RAG search hit's source file in the default text editor (Preview for
/// a PDF). The app is named explicitly, so the file is displayed, never run.
///
/// The webview supplies only the corpus *name* and the *relative* path RAG
/// itself stored (`RagHit.path`, which is `file.strip_prefix(root)` at ingest
/// time). The absolute path is reconstructed BACKEND-SIDE from the corpus's
/// own recorded `root_path` — never from caller input — so a hostile/buggy
/// caller can't coax this into opening an arbitrary file:
///   * the corpus root comes from `rag::list_corpora()` (the DB), not the call;
///   * the joined path is canonicalized and must stay UNDER the canonical
///     corpus root (defeats `..` traversal and symlink escape); and
///   * a path that canonicalizes into a protected/credential location
///     (`~/.ssh`, the Keychain dir, …) is refused via `is_protected_read_path`,
///     matching the ingest-time confinement so an indexed-then-moved symlink
///     can't be reopened into a protected file; and
///   * the real file must be a regular file of a type RAG ingests.
///
/// Byte-range jump (`RagHit.start_byte`) is NOT honored: there is no portable
/// "goto offset", so this opens the file, not the exact chunk. (The agent's
/// `open_path_in_editor` does line-jumping, but it takes an absolute path and a
/// separate gate; reusing it here would widen the input surface.)
#[tauri::command]
pub async fn rag_open_hit(corpus_name: String, rel_path: String) -> Result<(), String> {
    if corpus_name.trim().is_empty() || corpus_name.len() > 256 {
        return Err("invalid corpus name".into());
    }
    if rel_path.is_empty() || rel_path.len() > 4096 {
        return Err("invalid path".into());
    }
    // Resolve the corpus root + validate containment off the UI thread (DB read
    // + canonicalize + stat all touch the filesystem).
    let resolved = crate::commands::blocking(move || -> anyhow::Result<std::path::PathBuf> {
        // Corpus root comes from RAG's own records, not from the caller.
        let root_path = crate::rag::list_corpora()?
            .into_iter()
            .find(|c| c.name == corpus_name)
            .map(|c| c.root_path)
            .ok_or_else(|| anyhow::anyhow!("corpus '{corpus_name}' not found"))?;

        let root_canon = std::fs::canonicalize(&root_path)
            .map_err(|e| anyhow::anyhow!("corpus root '{root_path}' not accessible: {e}"))?;

        // Join the RAG-stored relative path, then canonicalize the result so
        // any `..` segment or intermediate symlink is collapsed before the
        // containment check.
        let joined = root_canon.join(&rel_path);
        let target = std::fs::canonicalize(&joined)
            .map_err(|e| anyhow::anyhow!("file '{rel_path}' not accessible: {e}"))?;

        // Must stay strictly inside the corpus root (defeats `..`/symlink escape).
        if !target.starts_with(&root_canon) {
            anyhow::bail!("resolved path escapes the corpus root");
        }
        // Never reopen into a protected/credential location even if a
        // workspace-internal symlink canonicalized there.
        if crate::agent::is_protected_read_path(&target) {
            anyhow::bail!("path is in a protected location");
        }
        let regular = std::fs::symlink_metadata(&target).is_ok_and(|m| m.is_file());
        if !regular || !crate::rag::is_text_ext(&target) {
            anyhow::bail!("not a document this app indexes");
        }
        Ok(target)
    })
    .await?;

    crate::agent::system::show_document(&resolved).await
}

/// Append a diagnostic line to `~/.local-llm-app/diag.log`. Best-effort —
/// errors are swallowed and `()` is returned regardless. Each call timestamps
/// the entry and appends a newline.
///
/// Rotation (infra audit M12, 2026-05-24): when the file exceeds
/// `MAX_LOG_BYTES`, the most recent half is retained and the rest dropped.
/// Mirrors the `crash_log` rotation pattern so `diag.log` doesn't grow
/// unbounded under heavy frontend logging.
#[tauri::command]
pub async fn append_diag_log(line: String) -> Result<(), String> {
    // Off the UI thread: this is called on a hot frontend logging path and the
    // rotation branch reads+rewrites up to 128 KiB synchronously. Run the whole
    // body on the blocking pool.
    crate::commands::blocking(move || -> anyhow::Result<()> {
        use std::fs::OpenOptions;
        use std::io::Write;
        // bug (low): the rotate+append below is a non-atomic read-modify-write.
        // Because this command runs its whole body on the blocking pool, two
        // concurrent IPC calls both observing the file over MAX_FILE_BYTES would
        // both truncate-write — the second clobbering the first's truncation and
        // any O_APPEND line that landed between, losing diag lines. Serialize the
        // entire critical section under a process-global lock so rotation and
        // append for diag.log are mutually exclusive. (crash_log avoids this only
        // by being driven from a single panic hook, so there's no lock to mirror.)
        static DIAG_LOG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = DIAG_LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = dirs::home_dir() else {
            anyhow::bail!("no home dir");
        };
        let dir = home.join(".local-llm-app");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("diag.log");
        // Cap individual line length so a single 50MB body doesn't fill disk.
        const MAX_LINE: usize = 256 * 1024;
        // Cap on the file as a whole (same shape as `crash_log::MAX_LOG_BYTES`).
        const MAX_FILE_BYTES: u64 = 256 * 1024;
        if let Ok(meta) = std::fs::metadata(&path) {
            if meta.len() > MAX_FILE_BYTES {
                if let Ok(data) = std::fs::read(&path) {
                    let keep = (MAX_FILE_BYTES as usize / 2).min(data.len());
                    let tail = &data[data.len() - keep..];
                    let _ = std::fs::write(&path, tail);
                }
            }
        }
        let safe = if line.len() > MAX_LINE {
            // Floor to the nearest char boundary — slicing mid-UTF-8-codepoint
            // panics, and `line` is a caller-supplied IPC arg.
            let mut end = MAX_LINE;
            while end > 0 && !line.is_char_boundary(end) {
                end -= 1;
            }
            &line[..end]
        } else {
            &line[..]
        };
        let ts = crate::crash_log::now_rfc3339();
        let record = format!("[{ts}] {safe}\n");
        let mut f = OpenOptions::new().create(true).append(true).open(&path)?;
        f.write_all(record.as_bytes())?;
        Ok(())
    })
    .await
}

/// Snapshot of the subsystem health/degradation registry. Observational only —
/// the UI renders a "Degraded" pill from any non-Ok entry and opens the
/// Diagnostics panel. Empty list = all recorded subsystems healthy / none
/// degraded.
#[tauri::command]
pub fn health_snapshot() -> Vec<crate::health::Subsystem> {
    crate::health::snapshot()
}

/// If the SQLite DB was found corrupt on startup and quarantined, returns the
/// path of the renamed corrupt file so the UI can surface it. `None` otherwise.
#[tauri::command]
pub fn db_recovery_notice() -> Option<String> {
    crate::history::recovery_notice()
}

/// Code review H8: when the SQLite layer fails to initialize (file
/// corrupt, disk full at startup, parent dir not writable), every
/// downstream IPC fails with a generic error. This wrapper surfaces the
/// underlying string so the UI can render an actionable banner instead.
/// Returns `None` when the DB is healthy.
#[tauri::command]
pub fn db_unavailable_notice() -> Option<String> {
    crate::history::db_unavailable_notice()
}

/// Best-effort host OS description for the diagnostics bundle.
fn os_description() -> String {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let detail = std::process::Command::new("sw_vers")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    format!("{os} {arch} {detail}").trim().to_string()
}

/// A string VALUE that looks like a credential regardless of its key name —
/// caught so secrets in arbitrarily-named fields don't slip past the name
/// filter. Conservative on purpose (prefix + embedded-URL-credential only) so
/// it doesn't over-redact useful debug data like file paths or model ids.
pub(crate) fn value_looks_secret(s: &str) -> bool {
    let t = s.trim();
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xapp-",
        "glpat-",
        "AKIA",
        "ASIA",
        "AIza",
        "ya29.",
        "Bearer ",
        "-----BEGIN",
        // JWT (base64url of `{"` ) — the near-universal bearer-token shape.
        "eyJ",
    ];
    if PREFIXES.iter().any(|p| t.starts_with(p)) {
        return true;
    }
    // scheme://user:pass@host — credentials embedded in a URL.
    if let Some(rest) = t.split("://").nth(1) {
        if let Some(authority) = rest.split('/').next() {
            if authority.contains('@')
                && authority.split('@').next().is_some_and(|c| c.contains(':'))
            {
                return true;
            }
        }
    }
    false
}

/// A URL path segment that looks like a key: a known credential shape, a
/// UUID, or a long run of mixed letters and digits.
fn path_segment_looks_secret(seg: &str) -> bool {
    if seg.is_empty() {
        return false;
    }
    if value_looks_secret(seg) {
        return true;
    }
    let uuid = seg.len() == 36
        && seg.char_indices().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
    if uuid {
        return true;
    }
    seg.split(|c: char| !c.is_ascii_alphanumeric()).any(|run| {
        run.len() >= 20
            && run.chars().any(|c| c.is_ascii_digit())
            && run.chars().any(|c| c.is_ascii_alphabetic())
    })
}

/// Mask the secret-bearing parts of a URL token: userinfo (`user:pass@`),
/// every query value (`?api_key=…` → `?api_key=<redacted>`), key-like path
/// segments and the fragment. Scheme, host, other path segments and query
/// parameter names are kept.
pub(crate) fn mask_url_userinfo(tok: &str) -> String {
    let Some(i) = tok.find("://") else {
        return tok.to_string();
    };
    let (scheme, rest) = tok.split_at(i + 3);
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(auth_end);
    let authority = match authority.rfind('@') {
        Some(at) => format!("<redacted>@{}", &authority[at + 1..]),
        None => authority.to_string(),
    };
    let (path, after) = tail.split_at(tail.find(['?', '#']).unwrap_or(tail.len()));
    let path: String = path
        .split('/')
        .map(|seg| {
            if path_segment_looks_secret(seg) {
                "<redacted>"
            } else {
                seg
            }
        })
        .collect::<Vec<_>>()
        .join("/");
    let query = after
        .strip_prefix('?')
        .map(|q| q.split('#').next().unwrap_or(""))
        .unwrap_or("");
    let params: Vec<String> = query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| match p.split_once('=') {
            Some((k, _)) => format!("{k}=<redacted>"),
            None => "<redacted>".to_string(),
        })
        .collect();
    if params.is_empty() {
        format!("{scheme}{authority}{path}")
    } else {
        format!("{scheme}{authority}{path}?{}", params.join("&"))
    }
}

/// Best-effort redaction of secret-looking tokens from a PLAIN-TEXT log before it
/// enters the shareable diagnostics bundle. The JSON settings section gets the
/// structural `redact_secrets`, but the bundled logs (app.log/crash.log/diag.log)
/// are free-form and can carry credentials — most concretely MCP-server spawn
/// args like `--token ghp_…` / `--api-key sk_…` / `postgres://u:p@host`, plus any
/// Bearer/JWT/key reflected into a log line. Scan each whitespace token with the
/// same credential-shape predicate used for settings + mask URL userinfo, so the
/// bundle a user attaches to a bug report no longer leaks secrets (sec audit
/// 2026-06: redaction previously covered ONLY settings.json, not the logs).
fn redact_log_text(s: &str) -> String {
    s.split_inclusive(char::is_whitespace)
        .map(|piece| {
            let end = piece.trim_end_matches(char::is_whitespace).len();
            let (tok, ws) = piece.split_at(end);
            if tok.is_empty() {
                piece.to_string()
            } else if tok.contains("://") {
                format!("{}{ws}", mask_url_userinfo(tok))
            } else if value_looks_secret(tok) {
                format!("<redacted>{ws}")
            } else {
                piece.to_string()
            }
        })
        .collect()
}

/// A URL string with its userinfo, query values and key-like path segments masked (keys in a query
/// string are as secret as a token); `None` when there is nothing to mask.
fn mask_url_value(s: &str) -> Option<String> {
    if !s.contains("://") {
        return None;
    }
    let masked = mask_url_userinfo(s);
    (masked != s).then_some(masked)
}

/// Recursively mask secret-bearing values for the shareable diagnostics
/// bundle. Redacts when (a) the KEY name looks secret-bearing, (b) the VALUE
/// looks like a credential, or (c) we're inside an MCP-server `env` block —
/// those hold arbitrary, often-credential values under names we can't predict
/// (GH_PAT, DATABASE_URL, …), so every string value there is masked. Keeps the
/// JSON shape readable; no plaintext key/token leaks. SEC-MED (2026-05-30).
fn redact_secrets(value: &mut serde_json::Value) {
    redact_secrets_inner(value, false);
}

fn redact_secrets_inner(value: &mut serde_json::Value, redact_all_strings: bool) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                let kl = k.to_ascii_lowercase();
                let name_secret = kl.contains("key")
                    || kl.contains("token")
                    || kl.contains("secret")
                    || kl.contains("password")
                    || kl.contains("passwd")
                    || kl.contains("auth")
                    || kl.contains("credential")
                    || kl.contains("bearer");
                // Any object under an `env` key (MCP server environment) →
                // redact every string value within it.
                let child_redact_all = redact_all_strings || kl == "env";
                let redact_this = v.is_string()
                    && (redact_all_strings
                        || name_secret
                        || value_looks_secret(v.as_str().unwrap_or("")));
                if redact_this {
                    *v = serde_json::Value::String("__redacted__".into());
                } else if let Some(masked) = v.as_str().and_then(mask_url_value) {
                    *v = serde_json::Value::String(masked);
                } else {
                    redact_secrets_inner(v, child_redact_all);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for v in items.iter_mut() {
                // Redact credential-shaped string ELEMENTS too — e.g. an MCP
                // server's `args: ["--token", "ghp_…"]` or
                // `["--header", "Authorization: Bearer …"]`. Without this an
                // array-positioned secret would survive into the shared bundle
                // (the object-key path never sees it). SEC-MED (2026-05-30).
                if let serde_json::Value::String(s) = v {
                    if redact_all_strings || value_looks_secret(s) {
                        *v = serde_json::Value::String("__redacted__".into());
                        continue;
                    }
                    if let Some(masked) = mask_url_value(s) {
                        *v = serde_json::Value::String(masked);
                        continue;
                    }
                }
                redact_secrets_inner(v, redact_all_strings);
            }
        }
        _ => {}
    }
}

/// Reject obviously dangerous destinations for a write performed by a
/// privileged backend command. The diagnostics bundle path comes from a save
/// dialog, but a hostile or buggy caller could pass anything — so we apply
/// the same shape constraints as the agent's `validate_for_write`: absolute
/// path, no `..` traversal, and not pointing into the system/credential
/// directories the agent fs layer denylists.
///
/// Thin wrapper over `commands::path_safety::validate_write_dest` so the
/// diagnostics bundle, the DB backup, the export JSON, and the import JSON
/// share one canonical denylist + symlink-refusal pass.
fn validate_diagnostics_dest(dest: &str) -> Result<std::path::PathBuf, String> {
    super::path_safety::validate_write_dest(dest)
}

/// Read `~/.local-llm-app/diag.log` (the frontend diagnostic ring) for the
/// bundle. Returns an empty string if the file is absent. Capped to the same
/// 256 KiB ceiling the file rotates at so a hostile/runaway log can't balloon
/// the bundle. Path derived from `logging::log_path()` — never caller input.
fn read_diag_log() -> String {
    let Some(path) =
        crate::logging::log_path().and_then(|p| p.parent().map(|d| d.join("diag.log")))
    else {
        return String::new();
    };
    match std::fs::read(&path) {
        Ok(bytes) => {
            const MAX: usize = 256 * 1024;
            let slice = if bytes.len() > MAX {
                &bytes[bytes.len() - MAX..]
            } else {
                &bytes[..]
            };
            String::from_utf8_lossy(slice).into_owned()
        }
        Err(_) => String::new(),
    }
}

/// Build the redacted settings.json text for the bundle (or a placeholder
/// describing why it's unavailable). Secrets are masked by `redact_secrets`.
fn settings_section_for_bundle() -> String {
    match crate::settings::settings_path_for_diagnostics() {
        Some(p) => match std::fs::read_to_string(&p) {
            Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
                Ok(mut v) => {
                    redact_secrets(&mut v);
                    serde_json::to_string_pretty(&v)
                        .unwrap_or_else(|_| "<settings serialize failed>".into())
                }
                Err(_) => "<settings.json is not valid JSON>".into(),
            },
            Err(_) => "<settings.json not found>".into(),
        },
        None => "<settings path unavailable>".into(),
    }
}

/// Write the `(name, body)` sections as deflated entries of a real ZIP into
/// `writer`. Factored out of `export_diagnostics_bundle` so the archive shape
/// is unit-testable without the IPC/path-validation machinery.
fn write_zip_sections<W: std::io::Write + std::io::Seek>(
    writer: W,
    sections: &[(&str, &str)],
) -> anyhow::Result<()> {
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    let mut zw = zip::ZipWriter::new(writer);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, body) in sections {
        zw.start_file(*name, opts)?;
        zw.write_all(body.as_bytes())?;
    }
    zw.finish()?;
    Ok(())
}

/// Write a real `.zip` diagnostics bundle to `dest_path` containing separate
/// entries for `app.log` (tail), `crash.log`, `diag.log`, settings.json with
/// secret-like values redacted, and a `manifest.txt` header (app version, host
/// OS, generation time). Turns "the app misbehaved" into a single actionable
/// artifact the user can attach to a bug report. Stores entries deflated; the
/// DB is intentionally NOT included (it can be large and may hold private chat
/// history — the dedicated "Back up database" action handles that explicitly).
#[tauri::command]
pub async fn export_diagnostics_bundle(dest_path: String) -> Result<(), String> {
    let dest_resolved = validate_diagnostics_dest(&dest_path)?;

    // Heavy + blocking: multi-256 KiB log reads, a `sw_vers` subprocess
    // (os_description), and a file write. Run off the UI thread.
    crate::commands::blocking(move || -> anyhow::Result<()> {
        let app_log = crate::logging::read_tail(256 * 1024);
        let crash_log = crate::crash_log::read_log();
        let diag_log = read_diag_log();
        let settings_section = settings_section_for_bundle();

        let manifest = format!(
            "===== Froglips Diagnostics Bundle =====\n\
             app version: {version}\n\
             os: {os}\n\
             generated: {ts}\n\
             \n\
             Contents:\n\
             - app.log       rolling application log (tail; secret-like values redacted)\n\
             - crash.log     panic / crash records (secret-like values redacted)\n\
             - diag.log      frontend diagnostic ring buffer (secret-like values redacted)\n\
             - settings.json app settings (secret-like values redacted)\n",
            version = env!("CARGO_PKG_VERSION"),
            os = os_description(),
            ts = crate::crash_log::now_rfc3339(),
        );

        let empty_or = |s: &str| if s.is_empty() { "<empty>" } else { s }.to_string();
        // Logs are free-form text — run the plain-text secret redactor over each
        // (settings.json is already structurally redacted by settings_section).
        let sections: [(&str, String); 5] = [
            ("manifest.txt", manifest),
            ("app.log", empty_or(&redact_log_text(&app_log))),
            ("crash.log", empty_or(&redact_log_text(&crash_log))),
            ("diag.log", empty_or(&redact_log_text(&diag_log))),
            ("settings.json", settings_section),
        ];
        let section_refs: Vec<(&str, &str)> =
            sections.iter().map(|(n, b)| (*n, b.as_str())).collect();

        // Write to a temp file in the destination's own directory, then rename
        // into place so a partial/aborted write never leaves a corrupt .zip at
        // `dest_resolved`. Same parent dir keeps the rename atomic (no cross-FS
        // copy). validate_diagnostics_dest already proved the path is safe.
        let parent = dest_resolved
            .parent()
            .ok_or_else(|| anyhow::anyhow!("destination has no parent directory"))?;
        let tmp = parent.join(format!(".froglips-diag-{}.zip.tmp", std::process::id()));

        let result = (|| -> anyhow::Result<()> {
            let file = std::fs::File::create(&tmp)?;
            write_zip_sections(file, &section_refs)
        })();

        match result {
            Ok(()) => {
                std::fs::rename(&tmp, &dest_resolved)?;
                Ok(())
            }
            Err(e) => {
                // Best-effort cleanup of the partial temp file.
                let _ = std::fs::remove_file(&tmp);
                Err(e)
            }
        }
    })
    .await
}

/* ── Settings ────────────────────────────────────────────────────────────── */

#[tauri::command]
pub fn settings_get() -> settings::Settings {
    // Redact API keys before they cross to the webview — the frontend only
    // needs to know a key is set, never its plaintext value.
    settings::redacted(settings::load())
}

// NOTE: there is no hand-maintained key allowlist anymore. It drifted from the
// `Settings` struct repeatedly (2026-06-11, then 2026-06-24 — the latter
// silently bricked the v0.14.23 Tor/SOCKS proxy, which `settings_set` rejected
// as an "unknown settings key" so it could never be saved). `validate_settings_
// patch` now rejects unknown keys by round-tripping the patch through `Settings`
// and checking the `#[serde(flatten)] extra` catch-all (see there), making the
// struct the single source of truth — a new field is accepted automatically and
// can never silently drop again.

/// Per-field byte caps for the "About You" profile. Keeps a hostile or
/// runaway IPC call from injecting an unbounded blob into every system prompt.
const PROFILE_SHORT_MAX: usize = 200;
const PROFILE_LONG_MAX: usize = 2048;

/// Validate a `settings_set` patch before it is merged + persisted. Rejects
/// unknown top-level keys, bounds `mcp_servers` entries (name shape, args/env
/// sizes), and rejects obviously malformed `custom_backends`.
fn validate_settings_patch(
    patch: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    // Drift-proof unknown-key rejection. Round-trip the patch through `Settings`:
    // serde routes any key it doesn't recognize into the `#[serde(flatten)] extra`
    // catch-all, so a non-empty `extra` means the patch carried an unknown key.
    // This also type-checks every recognized field (stricter than the old
    // name-only allowlist) while accepting any current/future real field for
    // free. `web_proxy`'s `skip_serializing_if` doesn't matter here — that only
    // affects serialization, not the deserialize we do to validate.
    let probe: settings::Settings =
        serde_json::from_value(serde_json::Value::Object(patch.clone()))
            .map_err(|e| format!("invalid settings patch: {e}"))?;
    if let Some((k, _)) = probe.extra.iter().next() {
        return Err(format!("unknown settings key: {k}"));
    }

    if let Some(mcp) = patch.get("mcp_servers") {
        if !mcp.is_null() {
            let arr = mcp.as_array().ok_or("mcp_servers must be an array")?;
            if arr.len() > 64 {
                return Err("too many mcp_servers (max 64)".into());
            }
            for (i, srv) in arr.iter().enumerate() {
                let o = srv
                    .as_object()
                    .ok_or_else(|| format!("mcp_servers[{i}] must be an object"))?;
                let name = o
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| format!("mcp_servers[{i}] missing string 'name'"))?;
                crate::mcp::validate_name(name)
                    .map_err(|e| format!("mcp_servers[{i}] name: {e}"))?;
                // A remote server is identified by a non-empty `url` (its
                // `command` is ignored and may be empty); a local server needs
                // a command.
                let remote = match o.get("url") {
                    None | Some(serde_json::Value::Null) => false,
                    Some(serde_json::Value::String(u)) if u.trim().is_empty() => false,
                    Some(serde_json::Value::String(u)) => {
                        if u.len() > 2048 || u.contains('\0') {
                            return Err(format!("mcp_servers[{i}] 'url' invalid"));
                        }
                        crate::mcp::validate_remote_url(u)
                            .map_err(|e| format!("mcp_servers[{i}] url: {e}"))?;
                        true
                    }
                    Some(_) => return Err(format!("mcp_servers[{i}] 'url' must be a string")),
                };
                match o.get("command").and_then(|v| v.as_str()) {
                    // NUL would silently truncate the C string the kernel
                    // sees on exec, smuggling a hidden suffix past the UI.
                    Some(c) if !c.trim().is_empty() && c.len() <= 1024 && !c.contains('\0') => {}
                    Some(c) if remote && c.trim().is_empty() => {}
                    None if remote => {}
                    _ => return Err(format!("mcp_servers[{i}] 'command' invalid")),
                }
                if let Some(args) = o.get("args") {
                    let args = args
                        .as_array()
                        .ok_or_else(|| format!("mcp_servers[{i}] 'args' must be an array"))?;
                    if args.len() > 128 {
                        return Err(format!("mcp_servers[{i}] too many args (max 128)"));
                    }
                    for a in args {
                        match a.as_str() {
                            Some(s) if s.len() <= 4096 && !s.contains('\0') => {}
                            Some(s) if s.contains('\0') => {
                                return Err(format!("mcp_servers[{i}] arg contains NUL byte"))
                            }
                            Some(_) => {
                                return Err(format!("mcp_servers[{i}] arg exceeds 4096 bytes"))
                            }
                            None => return Err(format!("mcp_servers[{i}] args must be strings")),
                        }
                    }
                }
                if let Some(env) = o.get("env") {
                    let env = env
                        .as_object()
                        .ok_or_else(|| format!("mcp_servers[{i}] 'env' must be an object"))?;
                    if env.len() > 128 {
                        return Err(format!("mcp_servers[{i}] too many env vars (max 128)"));
                    }
                    for (ek, ev) in env {
                        if ek.is_empty() || ek.len() > 256 {
                            return Err(format!("mcp_servers[{i}] env key length out of range"));
                        }
                        // NUL or '=' in an env key would corrupt the
                        // child's environment block; reject both.
                        if ek.contains('\0') || ek.contains('=') {
                            return Err(format!("mcp_servers[{i}] env key has invalid byte"));
                        }
                        match ev.as_str() {
                            Some(s) if s.len() <= 16_384 && !s.contains('\0') => {}
                            Some(s) if s.contains('\0') => {
                                return Err(format!("mcp_servers[{i}] env value contains NUL byte"))
                            }
                            Some(_) => return Err(format!("mcp_servers[{i}] env value too large")),
                            None => {
                                return Err(format!("mcp_servers[{i}] env values must be strings"))
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(up) = patch.get("user_profile") {
        if !up.is_null() {
            let o = up.as_object().ok_or("user_profile must be an object")?;
            for k in o.keys() {
                if ![
                    "enabled",
                    "name",
                    "occupation",
                    "location",
                    "about",
                    "response_style",
                ]
                .contains(&k.as_str())
                {
                    return Err(format!("user_profile: unknown field '{k}'"));
                }
            }
            if let Some(v) = o.get("enabled") {
                if !v.is_null() && !v.is_boolean() {
                    return Err("user_profile.enabled must be a boolean".into());
                }
            }
            for (key, max) in [
                ("name", PROFILE_SHORT_MAX),
                ("occupation", PROFILE_SHORT_MAX),
                ("location", PROFILE_SHORT_MAX),
                ("about", PROFILE_LONG_MAX),
                ("response_style", PROFILE_LONG_MAX),
            ] {
                if let Some(v) = o.get(key) {
                    if v.is_null() {
                        continue;
                    }
                    match v.as_str() {
                        Some(s) if s.len() <= max => {}
                        Some(_) => return Err(format!("user_profile.{key} exceeds {max} bytes")),
                        None => return Err(format!("user_profile.{key} must be a string")),
                    }
                }
            }
        }
    }

    if let Some(cb) = patch.get("custom_backends") {
        if !cb.is_null() {
            let arr = cb.as_array().ok_or("custom_backends must be an array")?;
            if arr.len() > 64 {
                return Err("too many custom_backends (max 64)".into());
            }
            for (i, b) in arr.iter().enumerate() {
                let o = b
                    .as_object()
                    .ok_or_else(|| format!("custom_backends[{i}] must be an object"))?;
                for key in ["id", "name", "base_url", "model"] {
                    match o.get(key).and_then(|v| v.as_str()) {
                        Some(s) if !s.trim().is_empty() && s.len() <= 2048 => {}
                        _ => return Err(format!("custom_backends[{i}] '{key}' invalid")),
                    }
                }
                // The custom-backend id is used verbatim as a Keychain account.
                // Every other secret store is namespaced (`api:`, `mcp:`,
                // `messaging:`, `openrouter`); reject an id that contains the
                // namespace separator or is a reserved name so it can't collide
                // with / clobber another feature's secret (sec review 2026-06 MED).
                let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.contains(':') || id.eq_ignore_ascii_case("openrouter") {
                    return Err(format!(
                        "custom_backends[{i}] id must not contain ':' or be the reserved name 'openrouter' (it is used as a Keychain account)"
                    ));
                }
                let base = o.get("base_url").and_then(|v| v.as_str()).unwrap_or("");
                if !(base.starts_with("http://") || base.starts_with("https://")) {
                    return Err(format!("custom_backends[{i}] base_url must be http(s)"));
                }
                // Only when a key is being entered, so a list with an older
                // entry can still be saved. Every request checks it again.
                let new_key = o.get("api_key").and_then(|v| v.as_str());
                if new_key.is_some_and(|k| !k.is_empty() && k != settings::REDACTED_MARKER) {
                    let allow = o.get("allow_http_key").and_then(|v| v.as_bool());
                    crate::custom_backend::check_key_transport(base, allow)?;
                }
            }
        }
    }

    if let Some(sa) = patch.get("saved_apis") {
        if !sa.is_null() {
            let arr = sa.as_array().ok_or("saved_apis must be an array")?;
            if arr.len() > 64 {
                return Err("too many saved_apis (max 64)".into());
            }
            for (i, a) in arr.iter().enumerate() {
                let o = a
                    .as_object()
                    .ok_or_else(|| format!("saved_apis[{i}] must be an object"))?;
                for key in ["id", "name", "base_url"] {
                    match o.get(key).and_then(|v| v.as_str()) {
                        Some(s) if !s.trim().is_empty() && s.len() <= 2048 => {}
                        _ => return Err(format!("saved_apis[{i}] '{key}' invalid")),
                    }
                }
                let base = o.get("base_url").and_then(|v| v.as_str()).unwrap_or("");
                if !(base.starts_with("http://") || base.starts_with("https://")) {
                    return Err(format!("saved_apis[{i}] base_url must be http(s)"));
                }
            }
        }
    }

    // Messaging gateway (M3): the gateway runs the agent over chat platforms, so
    // a misconfigured channel is a control-plane risk. Enforce that an *enabled*
    // channel has a non-empty allowlist (an empty allowlist would let anyone who
    // finds the bot drive the agent — start() fails closed, but we reject early)
    // and the connection fields its connector requires. Disabled channels are
    // left lenient so a half-filled draft can still be saved.
    if let Some(msg) = patch.get("messaging") {
        if !msg.is_null() {
            let m = msg.as_object().ok_or("messaging must be an object")?;
            // Connection fields each connector reads when enabled (file stem →
            // required non-empty string keys). Telegram/discord/slack carry only
            // a Keychain token, so they need no settings-side string here.
            let required: &[(&str, &[&str])] = &[
                ("matrix", &["homeserver"]),
                ("mattermost", &["server_url"]),
                ("email", &["imap_host", "smtp_host", "username"]),
            ];
            for (channel, chan) in m {
                let c = chan
                    .as_object()
                    .ok_or_else(|| format!("messaging.{channel} must be an object"))?;
                let enabled = c.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                // Ports must be sane whether or not the channel is enabled, so a
                // bad value can't silently slip into a later enable.
                for (k, v) in c {
                    if k.ends_with("_port") && !v.is_null() {
                        // Require a real port (1..=65535). 0 is what a bad/empty
                        // UI field coerces to; accepting it would silently save a
                        // broken config that only fails at connect time (M9).
                        let ok = v
                            .as_u64()
                            .map(|n| n >= 1 && n <= u64::from(u16::MAX))
                            .or_else(|| {
                                v.as_str().map(|s| {
                                    s.trim().parse::<u16>().map(|p| p > 0).unwrap_or(false)
                                })
                            })
                            .unwrap_or(false);
                        if !ok {
                            return Err(format!(
                                "messaging.{channel}.{k} must be a port in 1..=65535"
                            ));
                        }
                    }
                }
                if !enabled {
                    continue;
                }
                // allowed_user_ids: required non-empty array of non-empty strings.
                let allowed = c
                    .get("allowed_user_ids")
                    .and_then(|v| v.as_array())
                    .ok_or_else(|| {
                        format!(
                            "messaging.{channel}: allowed_user_ids must be a non-empty array when enabled"
                        )
                    })?;
                if allowed.is_empty() {
                    return Err(format!(
                        "messaging.{channel}: allowed_user_ids must be a non-empty array when enabled — an empty allowlist would let anyone control the agent"
                    ));
                }
                for id in allowed {
                    match id.as_str() {
                        Some(s) if !s.trim().is_empty() => {}
                        _ => {
                            return Err(format!(
                                "messaging.{channel}: allowed_user_ids must contain only non-empty strings"
                            ))
                        }
                    }
                }
                // Connection fields the connector cannot run without.
                if let Some((_, keys)) = required.iter().find(|(name, _)| name == channel) {
                    for key in *keys {
                        match c.get(*key).and_then(|v| v.as_str()) {
                            Some(s) if !s.trim().is_empty() => {}
                            _ => {
                                return Err(format!(
                                "messaging.{channel}: '{key}' is required (non-empty) when enabled"
                            ))
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Settings a window other than the main one may change: view preferences
/// only. Everything else (servers, keys, backends, tools) is set from main.
const SECONDARY_WINDOW_SETTINGS: &[&str] = &["hardware_profile", "simple_mode"];

/// Refuses a patch from a non-main window that touches any other setting.
fn check_window_may_set(
    window_label: &str,
    patch: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    if window_label == "main" {
        return Ok(());
    }
    match patch
        .keys()
        .find(|k| !SECONDARY_WINDOW_SETTINGS.contains(&k.as_str()))
    {
        Some(key) => Err(format!(
            "The \"{key}\" setting can only be changed from the main Froglips window."
        )),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn settings_set(
    patch: serde_json::Value,
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<settings::Settings, String> {
    let patch_obj = patch
        .as_object()
        .ok_or("settings patch must be a JSON object")?;
    check_window_may_set(webview.label(), patch_obj)?;
    validate_settings_patch(patch_obj)?;
    // Reject a malformed anonymizing-proxy URL before it's persisted — a bad
    // value that silently failed open would be a deanonymizing leak.
    if let Some(serde_json::Value::String(proxy)) = patch_obj.get("web_proxy") {
        crate::net::validate_proxy_url(proxy)?;
    }
    // Hold the update lock across load→patch→save so a concurrent settings
    // write can't clobber this one (lost update). MED (2026-05-29).
    let _guard = settings::lock_for_update();
    let proxy_before = crate::net::proxy_url();
    let mut current = serde_json::to_value(settings::load()).map_err(|e| e.to_string())?;
    if let Some(c) = current.as_object_mut() {
        for (k, v) in patch_obj {
            c.insert(k.clone(), v.clone());
        }
    }
    let updated: settings::Settings = serde_json::from_value(current).map_err(|e| e.to_string())?;
    // Only a patch that names the proxy changes it; other saves keep it.
    if patch_obj.contains_key("web_proxy") {
        crate::net::set_proxy(updated.web_proxy.clone());
    }
    if patch_obj.contains_key("web_proxy_confirmed") {
        crate::net::set_confirmed_proxy(updated.web_proxy_confirmed.clone());
    }
    settings::save(&updated).map_err(|e| e.to_string())?;
    // Local MCP servers started under another proxy setting may go direct.
    crate::mcp::after_proxy_change(proxy_before);
    // Code review M5: notify the frontend so consumers (useChatSend's
    // per-send settings cache) can invalidate. Best-effort; emit failure
    // is non-fatal.
    use tauri::Emitter;
    let _ = app.emit("settings-changed", ());
    // Redact keys before returning — never echo plaintext back to the webview.
    Ok(settings::redacted(updated))
}

/* ── First-run setup wizard ─────────────────────────────────────────────── */

/// Returns whether the user has dismissed the first-run setup wizard.
/// Absent flag → `false` (i.e. legacy installs without the field rerun the
/// wizard once, then it self-marks complete).
#[tauri::command]
pub fn setup_complete_get() -> bool {
    settings::load().setup_complete.unwrap_or(false)
}

/// Persists the wizard's completion flag. Two callers:
///   * the wizard's "Done" button → `true`
///   * the Settings panel "Re-run setup wizard" button → `false`
#[tauri::command]
pub fn setup_complete_set(value: bool) -> Result<(), String> {
    let _guard = settings::lock_for_update();
    let mut s = settings::load();
    s.setup_complete = Some(value);
    settings::save(&s).map_err(|e| e.to_string())
}

/// Proxy status for the Privacy panel.
#[tauri::command]
pub async fn web_proxy_status() -> crate::net::ProxyStatus {
    crate::net::proxy_status().await
}

/// Let connections leave this Mac again after the user saved their proxy
/// choice in the Privacy panel, ending a hold from an unreadable settings file
/// on this launch and the next ones.
#[tauri::command]
pub fn web_proxy_resume() -> Result<(), String> {
    crate::health::clear("network");
    let proxy_before = crate::net::proxy_url();
    let resumed =
        crate::net::end_proxy_choice_hold(settings::settings_path_for_diagnostics().as_deref());
    crate::mcp::after_proxy_change(proxy_before);
    resumed
}

/* ── Quick prompt (menu-bar ephemeral prompt) ──────────────────────────── */

#[tauri::command]
pub async fn quick_prompt_submit(
    op_id: String,
    text: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if op_id.is_empty() || op_id.len() > 128 {
        return Err("invalid op_id".into());
    }
    quick_prompt::run(app, op_id, text).await
}

#[tauri::command]
pub fn quick_prompt_open(app: tauri::AppHandle) -> Result<(), String> {
    quick_prompt::ensure_window(&app).map_err(map_err)
}

#[tauri::command]
pub fn quick_prompt_hide(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(quick_prompt::QUICK_LABEL) {
        let _ = w.hide();
    }
    Ok(())
}

/* ── Custom OpenAI-compatible cloud backend ───────────────────────────── */

/// Stream a chat completion from a user-configured custom backend
/// (OpenRouter / Groq / etc). Emits `custom-chunk:{op_id}` deltas + a
/// terminal `custom-done:{op_id}` / `custom-error:{op_id}`. The API key is
/// pulled from the Keychain inside `custom_backend` and never crosses the
/// IPC boundary — the webview only ever supplies the backend id.
#[tauri::command]
pub async fn custom_chat_stream(
    op_id: String,
    backend_id: String,
    messages: Vec<crate::custom_backend::ChatMessage>,
    params: Option<crate::custom_backend::CustomChatParams>,
    model: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if op_id.is_empty() || op_id.len() > 128 {
        return Err("invalid op_id".into());
    }
    if backend_id.is_empty() || backend_id.len() > 128 {
        return Err("invalid backend_id".into());
    }
    crate::custom_backend::chat_stream(
        app,
        op_id,
        backend_id,
        messages,
        params.unwrap_or_default(),
        model,
    )
    .await
}

/// Stream a TOOL-CALLING chat completion from a custom/OpenRouter backend
/// (agent loop + Flows). Identical wiring to `custom_chat_stream` — the API
/// key never crosses IPC, the backend id resolves base_url + model + key in
/// Rust — but `params.tools` carries the tool schemas so the model can stream
/// `delta.tool_calls` over `custom-toolcall:{op_id}`.
#[tauri::command]
pub async fn custom_chat_stream_tools(
    op_id: String,
    backend_id: String,
    messages: Vec<crate::custom_backend::ChatMessage>,
    params: Option<crate::custom_backend::CustomChatParams>,
    model: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if op_id.is_empty() || op_id.len() > 128 {
        return Err("invalid op_id".into());
    }
    if backend_id.is_empty() || backend_id.len() > 128 {
        return Err("invalid backend_id".into());
    }
    crate::custom_backend::chat_stream_tools(
        app,
        op_id,
        backend_id,
        messages,
        params.unwrap_or_default(),
        model,
    )
    .await
}

/// Cancel an in-flight custom/OpenRouter chat stream by its `op_id`.
/// Best-effort: `true` if a stream was actually pending. (2026-05-30)
#[tauri::command]
pub fn custom_cancel(op_id: String) -> bool {
    crate::stream_cancel::cancel(&op_id)
}

/// Fetch the live OpenRouter model catalogue for the picker.
#[tauri::command]
pub async fn openrouter_list_models() -> Result<Vec<crate::custom_backend::OpenRouterModel>, String>
{
    crate::custom_backend::list_openrouter_models().await
}

/// Store (or clear, on empty) the OpenRouter API key in the Keychain.
#[tauri::command]
pub fn openrouter_set_key(key: String) -> Result<(), String> {
    crate::custom_backend::set_openrouter_key(&key)
}

/// Whether an OpenRouter key is configured (never returns the key itself).
#[tauri::command]
pub async fn openrouter_has_key() -> Result<bool, String> {
    Ok(crate::custom_backend::has_openrouter_key())
}

/* ── Multi-window: detached conversations ────────────────────────────── */

/// Stable, filesystem/label-safe label for a detached conversation window.
///
/// Tauri rejects labels containing slashes/whitespace and requires uniqueness,
/// so we derive the label deterministically from the conversation id. Reusing
/// the same convId twice intentionally yields the same label — that lets
/// `open_conversation_window` focus the existing window rather than crash on
/// duplicate-label.
fn detached_window_label(conversation_id: i64) -> String {
    format!("conv-{conversation_id}")
}

#[tauri::command]
pub async fn open_conversation_window(
    conversation_id: i64,
    title: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    open_conversation_window_impl(&app, conversation_id, title.as_deref())
}

/// Synchronous core for `open_conversation_window` so unit tests can exercise
/// the dedup-and-focus path without an async runtime. Generic over the Tauri
/// `Runtime` so `tauri::test::MockRuntime` can drive it in `#[cfg(test)]`.
fn open_conversation_window_impl<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    conversation_id: i64,
    title: Option<&str>,
) -> Result<String, String> {
    let label = detached_window_label(conversation_id);
    // If a window with this label is already open, focus it and bail. This
    // mirrors Slack/VSCode behavior where double-detach reopens the existing
    // window instead of stacking duplicates.
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(label);
    }
    let display_title = match title {
        Some(t) if !t.trim().is_empty() => format!("Froglips — {}", t.trim()),
        _ => format!("Froglips — Conversation {conversation_id}"),
    };
    // URL: dedicated detached entry (detached.html / main-detached.tsx) — it
    // mounts <DetachedChatView> directly instead of booting the full chat App
    // shell. The `detached=1` flag is retained so the legacy index.html branch
    // in main.tsx still resolves on fallback. The hash fragment isn't used
    // because Tauri's WebviewUrl::App collapses query strings cleanly.
    let url_path = format!("detached.html?detached=1&conversation_id={conversation_id}");
    WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url_path.into()))
        .title(display_title)
        .inner_size(700.0, 500.0)
        .min_inner_size(420.0, 320.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(label)
}

// `list_open_conversation_windows` IPC removed 2026-05-26 SE review
// round 2 — no FE consumer. The impl below is retained because the
// test at line ~658 still drives it (it validates the conv- label
// filter convention so future re-exposures are correct).
#[allow(dead_code)]
fn list_open_conversation_windows_impl<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Vec<String> {
    // Only return labels matching our convention so callers can map them
    // back to conversation ids. The main window's "main" label is filtered.
    app.webview_windows()
        .keys()
        .filter(|l| l.starts_with("conv-"))
        .cloned()
        .collect()
}

#[cfg(test)]
mod settings_validation_tests {
    use super::validate_settings_patch;

    fn obj(s: &str) -> serde_json::Map<String, serde_json::Value> {
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn accepts_known_keys() {
        assert!(validate_settings_patch(&obj(r#"{"theme":"dark"}"#)).is_ok());
        assert!(validate_settings_patch(&obj(r#"{"setup_complete":true}"#)).is_ok());
        assert!(validate_settings_patch(&obj(r#"{"simple_mode":true}"#)).is_ok());
        assert!(validate_settings_patch(&obj("{}")).is_ok());
    }

    #[test]
    fn rejects_unknown_top_level_key() {
        let err = validate_settings_patch(&obj(r#"{"evil":1}"#)).unwrap_err();
        assert!(err.contains("unknown settings key"), "got: {err}");
    }

    #[test]
    fn accepts_every_real_settings_field_no_allowlist_drift() {
        // Review H1 regression: the old hand-maintained allowlist drifted from
        // the Settings struct and silently rejected real keys — most painfully
        // `web_proxy`, so the v0.14.23 Tor/SOCKS proxy could never be saved.
        // These five were the keys missing at review time; each must now persist.
        for patch in [
            r#"{"web_proxy":"socks5h://127.0.0.1:9050"}"#,
            r#"{"inference_permits":2}"#,
            r#"{"backend_liveness_probe":false}"#,
            r#"{"max_concurrent_subagents":4}"#,
            r#"{"maintenance":{}}"#,
        ] {
            assert!(
                validate_settings_patch(&obj(patch)).is_ok(),
                "real settings key wrongly rejected: {patch}"
            );
        }
    }

    #[test]
    fn a_new_backend_key_over_plain_http_needs_the_users_choice() {
        let patch = |key: &str, extra: &str| {
            obj(&format!(
                r#"{{"custom_backends":[{{"id":"b","name":"B","base_url":"http://192.168.1.5:8000","model":"m","api_key":"{key}"{extra}}}]}}"#
            ))
        };
        assert!(validate_settings_patch(&patch("sk-1", "")).is_err());
        assert!(validate_settings_patch(&patch("sk-1", r#","allow_http_key":true"#)).is_ok());
        // Without a new key the list still saves.
        assert!(validate_settings_patch(&patch("", "")).is_ok());
        assert!(validate_settings_patch(&patch("__keychain__", "")).is_ok());
    }

    #[test]
    fn round_trip_still_rejects_unknown_alongside_known() {
        // A patch mixing a valid key with a bogus one is rejected on the bogus
        // one (it lands in the serde flatten `extra` catch-all).
        let err = validate_settings_patch(&obj(r#"{"theme":"dark","bogus_key":1}"#)).unwrap_err();
        assert!(err.contains("unknown settings key"), "got: {err}");
    }

    #[test]
    fn validates_mcp_server_entries() {
        // Good entry passes.
        assert!(validate_settings_patch(&obj(
            r#"{"mcp_servers":[{"name":"fs-1","command":"node","args":["x"],"env":{"K":"v"}}]}"#
        ))
        .is_ok());
        // Bad server name shape is rejected.
        assert!(validate_settings_patch(&obj(
            r#"{"mcp_servers":[{"name":"bad name","command":"node"}]}"#
        ))
        .is_err());
        // Empty command is rejected.
        assert!(
            validate_settings_patch(&obj(r#"{"mcp_servers":[{"name":"ok","command":""}]}"#))
                .is_err()
        );
        // Oversized arg is rejected.
        let big = "a".repeat(5000);
        let patch =
            format!(r#"{{"mcp_servers":[{{"name":"ok","command":"node","args":["{big}"]}}]}}"#);
        assert!(validate_settings_patch(&obj(&patch)).is_err());
    }

    #[test]
    fn accepts_a_mixed_list_of_local_and_remote_servers() {
        // A remote entry has an empty command and a url; saving it next to a
        // local server must work (it used to reject the whole list).
        assert!(validate_settings_patch(&obj(
            r#"{"mcp_servers":[{"name":"fs","command":"node","args":["x"]},{"name":"notes","command":"","url":"https://mcp.example.com/mcp","enabled":false}]}"#
        ))
        .is_ok());
        // `command` may be absent for a remote entry.
        assert!(validate_settings_patch(&obj(
            r#"{"mcp_servers":[{"name":"r","url":"http://127.0.0.1:9000/mcp"}]}"#
        ))
        .is_ok());
        // The url is validated like a typed remote endpoint.
        for bad in [
            r#"{"mcp_servers":[{"name":"r","command":"","url":"ftp://x/y"}]}"#,
            r#"{"mcp_servers":[{"name":"r","command":"","url":"https://169.254.169.254/"}]}"#,
            r#"{"mcp_servers":[{"name":"r","command":"","url":"not a url"}]}"#,
            r#"{"mcp_servers":[{"name":"r","command":"","url":5}]}"#,
        ] {
            assert!(
                validate_settings_patch(&obj(bad)).is_err(),
                "accepted: {bad}"
            );
        }
        // An empty url does not make an entry remote: a command is required.
        assert!(validate_settings_patch(&obj(
            r#"{"mcp_servers":[{"name":"r","command":"","url":""}]}"#
        ))
        .is_err());
    }

    #[test]
    fn rejects_nul_in_mcp_command_args_env() {
        // JSON `\x00` escape parses to a string containing an embedded NUL.
        let cmd_nul = "{\"mcp_servers\":[{\"name\":\"ok\",\"command\":\"node\\u0000evil\"}]}";
        assert!(validate_settings_patch(&obj(cmd_nul)).is_err());
        let arg_nul =
            "{\"mcp_servers\":[{\"name\":\"ok\",\"command\":\"node\",\"args\":[\"a\\u0000b\"]}]}";
        assert!(validate_settings_patch(&obj(arg_nul)).is_err());
        let ekey_nul =
            "{\"mcp_servers\":[{\"name\":\"ok\",\"command\":\"node\",\"env\":{\"K\\u0000X\":\"v\"}}]}";
        assert!(validate_settings_patch(&obj(ekey_nul)).is_err());
        // '=' in env key (would corrupt the environment block).
        let ekey_eq = r#"{"mcp_servers":[{"name":"ok","command":"node","env":{"K=X":"v"}}]}"#;
        assert!(validate_settings_patch(&obj(ekey_eq)).is_err());
        let eval_nul =
            "{\"mcp_servers\":[{\"name\":\"ok\",\"command\":\"node\",\"env\":{\"K\":\"a\\u0000b\"}}]}";
        assert!(validate_settings_patch(&obj(eval_nul)).is_err());
    }

    #[test]
    fn rejects_malformed_custom_backends() {
        // Missing required field.
        assert!(validate_settings_patch(&obj(
            r#"{"custom_backends":[{"id":"a","name":"n","model":"m"}]}"#
        ))
        .is_err());
        // Non-http base_url.
        assert!(validate_settings_patch(&obj(
            r#"{"custom_backends":[{"id":"a","name":"n","base_url":"ftp://x","model":"m"}]}"#
        ))
        .is_err());
        // Well-formed entry passes.
        assert!(validate_settings_patch(&obj(
            r#"{"custom_backends":[{"id":"a","name":"n","base_url":"https://x","model":"m"}]}"#
        ))
        .is_ok());
    }
}

#[cfg(test)]
mod multi_window_tests {
    use super::*;

    #[test]
    fn other_windows_may_change_view_settings_only() {
        let patch = |v: serde_json::Value| v.as_object().unwrap().clone();
        assert!(
            check_window_may_set("main", &patch(serde_json::json!({"mcp_servers": []}))).is_ok()
        );
        assert!(
            check_window_may_set("conv-3", &patch(serde_json::json!({"simple_mode": true})))
                .is_ok()
        );
        assert!(check_window_may_set(
            "conv-3",
            &patch(serde_json::json!({"hardware_profile": null, "simple_mode": false}))
        )
        .is_ok());
        for key in [
            "mcp_servers",
            "custom_backends",
            "saved_apis",
            "computer_use_enabled",
            "web_proxy",
        ] {
            let err = check_window_may_set(
                "conv-3",
                &patch(serde_json::json!({ "simple_mode": true, key: [] })),
            )
            .unwrap_err();
            assert!(
                err.contains(key) && err.contains("main Froglips window"),
                "{err}"
            );
            assert!(check_window_may_set("quick", &patch(serde_json::json!({ key: [] }))).is_err());
        }
    }

    #[test]
    fn detached_label_is_stable_and_safe() {
        // Same id → same label (so dedup-by-label in open_conversation_window
        // can map convId back to an existing window).
        assert_eq!(detached_window_label(42), "conv-42");
        assert_eq!(detached_window_label(42), detached_window_label(42));
        // Negative ids are still label-safe (only alnum + '-').
        let label = detached_window_label(-1);
        assert!(label.starts_with("conv-"));
        assert!(label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    }

    #[test]
    fn open_conversation_window_dedups_to_focus() {
        // Build a real-but-mocked Tauri app so we can exercise the
        // get_webview_window + WebviewWindowBuilder code paths.
        let app = tauri::test::mock_app();
        let handle = app.handle().clone();

        // First open: builder runs, returns label.
        let first = open_conversation_window_impl(&handle, 7, Some("Hello"))
            .expect("first open should succeed");
        assert_eq!(first, "conv-7");

        // Second open with same id MUST NOT error on duplicate label —
        // it should detect the existing window and focus instead.
        let second = open_conversation_window_impl(&handle, 7, Some("Hello"))
            .expect("second open should focus, not crash");
        assert_eq!(second, "conv-7");

        // list_open_conversation_windows should report only conv-* labels
        // (excludes any "main" window). MockRuntime may or may not surface
        // the window — accept either, the load-bearing check is the
        // no-crash invariant above.
        let open = list_open_conversation_windows_impl(&handle);
        if !open.is_empty() {
            assert!(open.iter().any(|l| l == "conv-7"));
        }
    }
}

#[cfg(test)]
mod redaction_tests {
    use super::*;

    #[test]
    fn settings_redaction_masks_query_keys_in_urls() {
        let mut v = serde_json::json!({
            "mcp_servers": [
                {"name": "r", "command": "", "url": "https://h.example/mcp?api_key=SECRET"},
                {"name": "l", "command": "node", "args": ["--endpoint", "https://h.example/?k=S2"]}
            ],
            "ollama_url": "http://127.0.0.1:11434"
        });
        redact_secrets(&mut v);
        let out = v.to_string();
        assert!(!out.contains("SECRET") && !out.contains("S2"), "{out}");
        assert!(
            out.contains("https://h.example/mcp?api_key=<redacted>"),
            "{out}"
        );
        // Plain URLs are kept readable.
        assert_eq!(v["ollama_url"], "http://127.0.0.1:11434");
    }

    #[test]
    fn mask_url_userinfo_masks_query_values_and_fragment() {
        assert_eq!(
            mask_url_userinfo("https://host.example/mcp?api_key=SECRET&v=2#frag"),
            "https://host.example/mcp?api_key=<redacted>&v=<redacted>"
        );
        assert_eq!(
            mask_url_userinfo("https://user:pw@host.example/mcp?token=T"),
            "https://<redacted>@host.example/mcp?token=<redacted>"
        );
        assert_eq!(
            mask_url_userinfo("https://host.example?SECRET"),
            "https://host.example?<redacted>"
        );
        // An '@' in the query is not userinfo; the host is kept.
        assert_eq!(
            mask_url_userinfo("https://host.example/p?email=a@b.example"),
            "https://host.example/p?email=<redacted>"
        );
        // Plain URLs and non-URLs are unchanged.
        assert_eq!(
            mask_url_userinfo("https://host.example/mcp"),
            "https://host.example/mcp"
        );
        assert_eq!(mask_url_userinfo("plain-token"), "plain-token");
        // The log-text redactor uses the same rule.
        assert_eq!(
            redact_log_text("starting https://h.example/mcp?key=abc now"),
            "starting https://h.example/mcp?key=<redacted> now"
        );
    }

    #[test]
    fn mask_url_userinfo_masks_keys_in_the_path() {
        let key = concat!("a8F3kQ9z", "Lm2Xv7Pq4Rt6Wy1B");
        let masked = mask_url_userinfo(&format!("https://mcp.example/s/{key}/sse"));
        assert_eq!(masked, "https://mcp.example/s/<redacted>/sse");
        assert_eq!(
            mask_url_userinfo("https://mcp.example/mcp/sk-ak-abc/sse"),
            "https://mcp.example/mcp/<redacted>/sse"
        );
        assert_eq!(
            mask_url_userinfo(
                "https://mcp.example/server/0f8fad5b-d9cb-469f-a165-70867728950e/mcp"
            ),
            "https://mcp.example/server/<redacted>/mcp"
        );
        let logged = redact_log_text(&format!("connect https://mcp.example/{key}/mcp ok"));
        assert!(!logged.contains(key), "{logged}");
        // Ordinary paths, model names and versions stay readable.
        for url in [
            "https://mcp.example/v1/mcp",
            "https://huggingface.co/mlx-community/Qwen2.5-7B-Instruct-4bit",
            "https://registry.example/v0/servers/io.github.user/server-filesystem",
        ] {
            assert_eq!(mask_url_userinfo(url), url);
        }
    }

    #[test]
    fn diagnostics_bundle_redacts_secrets() {
        let mut v = serde_json::json!({
            "theme": "dark",
            "workspace_root": "/Users/joe/proj2",          // path w/ digit: must survive
            "custom_backends": [
                { "id": "x", "name": "vLLM", "api_key": "sk-secret123", "base_url": "http://127.0.0.1:8000" }
            ],
            "mcp_servers": [
                {
                    "name": "gh",
                    "command": "npx",
                    "args": ["server", "--token", "ghp_realtoken", "--port", "3000"],
                    "env": { "GH_PAT": "ghp_envtoken", "REGION": "us-east-1", "DEBUG": "1" }
                }
            ],
            // A standalone credential-shaped value (JWT) under a non-secret key.
            "session": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
        });
        redact_secrets(&mut v);
        let s = serde_json::to_string(&v).unwrap();

        // Secrets gone.
        assert!(!s.contains("sk-secret123"), "api_key leaked");
        assert!(!s.contains("ghp_realtoken"), "args token leaked");
        assert!(!s.contains("ghp_envtoken"), "env token leaked");
        assert!(
            !s.contains("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"),
            "JWT leaked"
        );

        // Non-secrets preserved (env blanket redacts REGION/DEBUG too — that's
        // acceptable over-redaction; the load-bearing checks are paths + names).
        assert!(
            s.contains("/Users/joe/proj2"),
            "workspace path over-redacted"
        );
        assert!(s.contains("dark"), "theme over-redacted");
        assert!(s.contains("\"name\":\"gh\""), "server name over-redacted");
        // Non-secret positional args survive.
        assert!(s.contains("server"), "non-secret arg over-redacted");
        assert!(s.contains("3000"), "port arg over-redacted");
    }

    #[test]
    fn diagnostics_bundle_is_a_real_readable_zip() {
        // Build the archive exactly as the command does (same helper), then
        // re-open it with the zip *reader* to prove it's a genuine .zip — not a
        // text blob mislabeled with a .zip extension — and that every named
        // entry round-trips. Regression for the old behaviour where the bundle
        // was a concatenated text file written to a .zip path.
        use std::io::{Cursor, Read};
        let sections: [(&str, &str); 3] = [
            ("manifest.txt", "Froglips Diagnostics Bundle"),
            ("app.log", "<empty>"),
            ("settings.json", "{\"theme\":\"dark\"}"),
        ];
        let mut buf: Vec<u8> = Vec::new();
        write_zip_sections(Cursor::new(&mut buf), &sections).expect("zip write");

        // Local-file-header magic — a real ZIP starts with "PK\x03\x04".
        assert_eq!(&buf[..4], b"PK\x03\x04", "not a ZIP local file header");

        let mut archive = zip::ZipArchive::new(Cursor::new(&buf)).expect("open zip");
        assert_eq!(archive.len(), 3, "entry count");
        for (name, body) in sections {
            let mut entry = archive
                .by_name(name)
                .unwrap_or_else(|_| panic!("missing {name}"));
            let mut got = String::new();
            entry.read_to_string(&mut got).expect("read entry");
            assert_eq!(got, body, "{name} body round-trips");
        }
    }
}

/* ── Native dictation (2026-06-11) ──────────────────────────────────────
 * webkitSpeechRecognition is default-denied inside WKWebView (wry has no
 * speech permission delegate), so dictation runs app-side — see
 * dictation.rs. Spawned on a blocking thread: the first call can block up
 * to two TCC prompts long. */

#[tauri::command]
pub async fn dictation_start(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        super::blocking(move || crate::dictation::start(app).map_err(|e| anyhow::anyhow!(e))).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("dictation is macOS-only".into())
    }
}

#[tauri::command]
pub async fn dictation_stop() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        super::blocking(|| {
            crate::dictation::stop();
            Ok(())
        })
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}
