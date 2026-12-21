use serde::Serialize;
use std::process::Stdio;
use std::time::Instant;

use super::fs::{
    err_string, validate_for_write, ToolError, MAX_READ_BYTES, MAX_SHELL_OUTPUT, MAX_WRITE_BYTES,
};
use super::shell::{classify_shell_risk, ShellResult};

/* ── applescript_run ─────────────────────────────────────────────────────── */

const APPLESCRIPT_TIMEOUT_SECS: u64 = 30;
const APPLESCRIPT_MAX_SCRIPT_BYTES: usize = 16_384;

pub async fn applescript_run(
    script: String,
    allow_unsandboxed: bool,
) -> Result<ShellResult, String> {
    if script.is_empty() || script.len() > APPLESCRIPT_MAX_SCRIPT_BYTES {
        return Err(err_string(ToolError::invalid("script length invalid")));
    }
    let sandboxed = super::shell::require_sandbox(allow_unsandboxed)?;
    let started = Instant::now();
    // osascript and any `do shell script` child run under the protected-path
    // rules (no reading ~/.ssh, Keychains, cookies; no writing startup files),
    // with secrets stripped from the env. The apps a script drives are NOT
    // caged: that is the tool's purpose, so it always asks first
    // (`classify_applescript_risk` never returns "normal").
    let mut cmd =
        super::shell::app_scripting_command(&["/usr/bin/osascript", "-e", script.as_str()]);
    super::shell::harden_env(&mut cmd, None);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let timeout = std::time::Duration::from_secs(APPLESCRIPT_TIMEOUT_SECS);
    // capped_output bounds stdout/stderr buffering (concurrent drain + hard cap)
    // so an osascript spewing unbounded output can't OOM the app. `harden=true`
    // also puts it in its own process group so a backgrounded `do shell script &`
    // is reaped on timeout.
    let (out, err, exit_code) = match tokio::time::timeout(
        timeout,
        super::shell::capped_output(cmd, MAX_SHELL_OUTPUT, true),
    )
    .await
    {
        Ok(Ok(triple)) => triple,
        Ok(Err(e)) => return Err(err_string(ToolError::io(e.to_string()))),
        Err(_) => {
            return Ok(ShellResult {
                stdout: String::new(),
                stderr: format!("timed out after {APPLESCRIPT_TIMEOUT_SECS}s"),
                exit_code: -1,
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: true,
                sandboxed,
            })
        }
    };
    // Review 2026-06 (medium/security): osascript output is at least as
    // untrusted as run_shell/clipboard output — AppleScript can read Mail,
    // Messages, Safari page contents, the clipboard, etc. Fence both channels
    // through the injection scanner before they re-enter the agent loop, exactly
    // as run_shell (shell.rs `fence_output`) and clipboard_get do.
    let stdout = super::injection_scan::scan_and_wrap(&String::from_utf8_lossy(&out)).0;
    let stderr = super::injection_scan::scan_and_wrap(&String::from_utf8_lossy(&err)).0;
    Ok(ShellResult {
        stdout,
        stderr,
        exit_code,
        duration_ms: started.elapsed().as_millis() as u64,
        timed_out: false,
        sandboxed,
    })
}

/// Risk heuristic for AppleScript payloads. Never "normal": a script that
/// drives another app (Terminal `do script`, Finder opening a file, System
/// Events) acts outside the shell cage, so every call needs its own approval
/// and no blanket or per-task trust covers it.
pub fn classify_applescript_risk(script: &str) -> &'static str {
    let lc = script.to_lowercase();
    // Shell escape inside AppleScript ⇒ apply the same shell heuristic.
    if lc.contains("do shell script") {
        // Scan every `do shell script` occurrence — a script can chain
        // several, and a later one could be the destructive one.
        let mut search_from = 0;
        while let Some(rel) = lc[search_from..].find("do shell script") {
            let start = search_from + rel;
            // Index `lc` (the lowercased string) here, NOT `script`: `start` is
            // a byte offset into `lc`, and some chars change byte length when
            // lowercased (Turkish 'İ', …), so slicing the original-case
            // `script` by an `lc` offset can land mid-codepoint and panic. The
            // shell-keyword risk heuristic is case-insensitive, so lowercase is
            // fine here. MED (2026-05-30).
            let tail = &lc[start..];
            if let Some(q1) = tail.find('"') {
                let after = &tail[q1 + 1..];
                if let Some(q2) = after.find('"') {
                    let inner = &after[..q2];
                    let sub = classify_shell_risk(inner);
                    if sub != "normal" {
                        return sub;
                    }
                }
            }
            search_from = start + "do shell script".len();
        }
        return "privileged";
    }
    let destructive: &[&str] = &[
        "tell application \"finder\" to delete",
        "empty trash",
        "tell application \"system events\" to shut down",
        "tell application \"system events\" to restart",
        "tell application \"system events\" to log out",
        "mount volume",
    ];
    if destructive.iter().any(|p| lc.contains(p)) {
        return "destructive";
    }
    if lc.contains("system events") && (lc.contains("keystroke") || lc.contains("click")) {
        return "privileged"; // synthetic input — can drive arbitrary UI
    }
    if lc.contains("with administrator privileges") {
        return "privileged";
    }
    // Everything else, including other ways to run a command or more script
    // text (`do script`, `run script`, `load script`, `write text`), still
    // drives another app: never "normal".
    "privileged"
}

/* ── Clipboard ───────────────────────────────────────────────────────────── */

/// Markers password managers and similar apps put on a copied secret
/// (nspasteboard.org): not to be shown, or only there for a moment.
const PRIVATE_CLIPBOARD_TYPES: &[&str] = &[
    "org.nspasteboard.ConcealedType",
    "org.nspasteboard.TransientType",
    "com.agilebits.onepassword",
];

/// True when the app that filled the clipboard marked its content as private.
#[cfg(target_os = "macos")]
fn clipboard_is_private() -> bool {
    pasteboard_is_private(None)
}

/// `named` = look at that pasteboard instead of the system clipboard.
#[cfg(target_os = "macos")]
fn pasteboard_is_private(named: Option<&str>) -> bool {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::{NSArray, NSString};
    autoreleasepool(|_| {
        // SAFETY: documented NSPasteboard class and instance methods with
        // their documented argument and return types; each result is retained
        // and may be nil.
        let board: Option<Retained<AnyObject>> = unsafe {
            match named {
                Some(n) => {
                    let n = NSString::from_str(n);
                    msg_send![class!(NSPasteboard), pasteboardWithName: &*n]
                }
                None => msg_send![class!(NSPasteboard), generalPasteboard],
            }
        };
        let Some(board) = board else { return false };
        let types: Option<Retained<NSArray<NSString>>> = unsafe { msg_send![&*board, types] };
        types.is_some_and(|t| {
            t.iter()
                .any(|s| PRIVATE_CLIPBOARD_TYPES.contains(&s.to_string().as_str()))
        })
    })
}

#[cfg(not(target_os = "macos"))]
fn clipboard_is_private() -> bool {
    false
}

pub async fn clipboard_get() -> Result<String, String> {
    let private = || {
        err_string(ToolError::Protected {
            message: "the app that filled the clipboard marked it as private (for example a \
                      password manager) — it was not read"
                .into(),
        })
    };
    if clipboard_is_private() {
        return Err(private());
    }
    let mut cmd = tokio::process::Command::new("/usr/bin/pbpaste");
    cmd.kill_on_drop(true);
    // capped_output bounds stdout buffering — clipboard contents are unbounded.
    let (out, _err, code) = super::shell::capped_output(cmd, MAX_READ_BYTES, false)
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if code != 0 {
        return Err(err_string(ToolError::io("pbpaste failed")));
    }
    // The content may have changed between the check and the read.
    if clipboard_is_private() {
        return Err(private());
    }
    // Clipboard contents are attacker-controllable — scan for prompt-injection
    // patterns and wrap with a DATA-only marker before the agent ingests them.
    let text = String::from_utf8_lossy(&out).into_owned();
    let (text, _n) = super::injection_scan::scan_and_wrap(&text);
    Ok(text)
}

pub async fn clipboard_set(text: String) -> Result<(), String> {
    if text.len() > MAX_WRITE_BYTES {
        return Err(err_string(ToolError::TooLarge {
            message: format!("clipboard text exceeds {MAX_WRITE_BYTES} bytes"),
        }));
    }
    use tokio::io::AsyncWriteExt;
    let mut child = tokio::process::Command::new("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    }
    let status = child
        .wait()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io("pbcopy failed")));
    }
    Ok(())
}

/* ── Open app + notifications ────────────────────────────────────────────── */

pub async fn open_app(name: String) -> Result<(), String> {
    // Validate app name — alphanumeric + space + dot/dash. Block argv injection.
    static APP_RE: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"^[A-Za-z0-9 ._-]+$").unwrap());
    if name.is_empty() || name.len() > 128 || !APP_RE.is_match(&name) {
        return Err(err_string(ToolError::invalid(
            "app name has illegal characters",
        )));
    }
    let status = tokio::process::Command::new("/usr/bin/open")
        .arg("-a")
        .arg(&name)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io(format!("open -a {name} failed"))));
    }
    Ok(())
}

pub async fn show_notification(title: String, body: String) -> Result<(), String> {
    // Parameterize via environment variables rather than interpolating user
    // input into the AppleScript source. AppleScript's `system attribute`
    // reads an env var verbatim — quotes, newlines, unicode look-alikes, and
    // backslashes inside the value are inert because they never touch the
    // script's tokenizer. The script source itself is a constant string,
    // so there is no way for the model to break out of the string literal
    // (the old approach swapped `"` → `'`, but a unicode close-quote, NEL,
    // or `\n` could still terminate or extend the line).
    if title.len() > 2048 || body.len() > 2048 {
        return Err(err_string(ToolError::invalid("notification text too long")));
    }
    // Reject NULs outright — env vars can't contain them and the spawn
    // would error in a less-clear way otherwise.
    if title.contains('\0') || body.contains('\0') {
        return Err(err_string(ToolError::invalid(
            "notification text may not contain NUL",
        )));
    }
    const SCRIPT: &str = r#"
        set t to (system attribute "FROGLIPS_NOTIF_TITLE")
        set b to (system attribute "FROGLIPS_NOTIF_BODY")
        display notification b with title t
    "#;
    let status = tokio::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(SCRIPT)
        .env("FROGLIPS_NOTIF_TITLE", &title)
        .env("FROGLIPS_NOTIF_BODY", &body)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io("osascript failed")));
    }
    Ok(())
}

/* ── Open path in editor ─────────────────────────────────────────────────── */

/// File types a citation may open. The same list the chat view turns into
/// citation chips (`CITATION_EXTS` in src/lib/markdown.ts, pinned by a test).
const CITATION_EXTS: &[&str] = &[
    "rs", "ts", "tsx", "js", "jsx", "py", "md", "json", "toml", "yml", "yaml", "sh", "html", "css",
];

/// A file a citation points at, after links are resolved.
#[derive(Serialize, Debug)]
pub struct OpenTarget {
    /// The file that would really be opened.
    pub path: String,
    /// True when that is not the path that was asked for.
    pub redirected: bool,
}

/// Find and check the file behind `path` without opening it, so the user can be
/// shown the real one first.
///
/// * `path` must be absolute or `~/...` — relative paths are rejected so a
///   citation can never resolve against the app's cwd.
/// * The real file must be a regular file (not a folder or app bundle) of a
///   type on [`CITATION_EXTS`], whatever the name of a link to it.
/// * It must stay under the workspace, or under a few well-known shared roots
///   (`/tmp`, `/private/tmp`, `/Volumes`), and never in a protected location.
pub fn resolve_open_target(path: &str) -> Result<OpenTarget, String> {
    if path.is_empty() || path.len() > super::fs::MAX_PATH_LEN {
        return Err(err_string(ToolError::invalid("path length invalid")));
    }
    if !(path.starts_with('/') || path.starts_with("~/") || path == "~") {
        return Err(err_string(ToolError::invalid(
            "path must be absolute or start with ~/",
        )));
    }
    // Resolve + canonicalize. `resolve_path(_, true)` rejects `..` and
    // surfaces NotFound errors for nonexistent targets.
    let resolved = super::fs::resolve_path(path, true)
        .map_err(|e| err_string(ToolError::invalid(e.to_string())))?;
    if !is_open_target_allowed(&resolved) {
        return Err(err_string(ToolError::Protected {
            message: "path is outside user-writable areas".into(),
        }));
    }
    let known_type = resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| CITATION_EXTS.contains(&e.to_ascii_lowercase().as_str()));
    let regular = std::fs::symlink_metadata(&resolved).is_ok_and(|m| m.is_file());
    if !known_type || !regular {
        return Err(err_string(ToolError::Protected {
            message: format!(
                "{} is not a text or source file, so it was not opened",
                resolved.display()
            ),
        }));
    }
    let asked = super::fs::expand_home(path).ok();
    Ok(OpenTarget {
        redirected: asked.as_deref() != Some(resolved.as_path()),
        path: resolved.to_string_lossy().into_owned(),
    })
}

/// Open `path` (optionally jumping to `line`) in the user's editor.
///
/// `path` must be what [`resolve_open_target`] returned: a path that resolves
/// somewhere else by now is refused, so the file that opens is the one the user
/// was shown.
///
/// Detection ladder:
///   1. `code --goto <path>:<line>` (VS Code on PATH)
///   2. `cursor --goto <path>:<line>` (Cursor on PATH)
///   3. the default text editor
///
/// Returns the program that actually ran (`"code"`, `"cursor"`, or `"open"`).
pub async fn open_path_in_editor(path: String, line: Option<u32>) -> Result<String, String> {
    let target = resolve_open_target(&path)?;
    if target.redirected {
        return Err(err_string(ToolError::Protected {
            message: format!(
                "this path is a link to {}, so it was not opened",
                target.path
            ),
        }));
    }
    let path_str = target.path;
    let goto_arg = match line {
        Some(n) if n > 0 => format!("{path_str}:{n}"),
        _ => path_str.clone(),
    };

    // Try VS Code, then Cursor, then fall back to the text editor. We probe by
    // attempting to run the editor with `--goto` directly; if the binary
    // isn't on PATH the spawn errors with NotFound and we move on. This
    // avoids a separate `which` round-trip and keeps the happy path one
    // process spawn.
    for prog in ["code", "cursor"] {
        let Some(path) = crate::programs::find(prog) else {
            continue;
        };
        match tokio::process::Command::new(path)
            .arg("--goto")
            .arg(&goto_arg)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status()
            .await
        {
            Ok(s) if s.success() => return Ok(prog.to_string()),
            // Binary not on PATH — try the next one. Any other error
            // (non-zero exit, IO error mid-run) is logged via Err so the
            // user can tell the editor was found but failed.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(s) => {
                return Err(err_string(ToolError::io(format!("{prog} exited {s}"))));
            }
            Err(e) => {
                return Err(err_string(ToolError::io(format!("{prog} failed: {e}"))));
            }
        }
    }
    show_document(std::path::Path::new(&path_str)).await?;
    Ok("open".to_string())
}

/// `open` arguments that show a document and never run it: the app is named, so
/// macOS does not pick one by the file's type, permissions or attributes.
fn show_document_args(path: &std::path::Path) -> Vec<std::ffi::OsString> {
    let is_pdf = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    let mut args: Vec<std::ffi::OsString> = if is_pdf {
        vec!["-b".into(), "com.apple.Preview".into()]
    } else {
        // The default text editor.
        vec!["-t".into()]
    };
    args.push(path.into());
    args
}

/// Show a checked file: PDFs in Preview, everything else in the default text
/// editor.
pub(crate) async fn show_document(path: &std::path::Path) -> Result<(), String> {
    let status = tokio::process::Command::new("/usr/bin/open")
        .args(show_document_args(path))
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io(format!("open exited {status}"))));
    }
    Ok(())
}

/// Whitelist of roots an editor-open is allowed to target. Anything outside
/// these prefixes (e.g. `/etc`, `/System`) is rejected.
fn is_open_target_allowed(canon: &std::path::Path) -> bool {
    // Never open a protected / credential / system file. Sec audit round 3:
    // a workspace-internal symlink can canonicalize into `~/.ssh` etc., which
    // `within_workspace` alone would still accept under the default ($HOME)
    // workspace — so consult the (case-insensitive) read gate first.
    if super::fs::is_protected_read_path(canon) {
        return false;
    }
    // Confine to the agent workspace (defaults to $HOME). Sec audit round 3:
    // previously this allowed ALL of $HOME regardless of the configured
    // workspace, so a narrower project scope didn't apply to editor-open.
    if super::fs::within_workspace(canon) {
        return true;
    }
    // A handful of conventional scratch / mount points outside the workspace.
    // /tmp and /private/tmp both appear because macOS resolves /tmp →
    // /private/tmp via symlink.
    for root in ["/tmp", "/private/tmp", "/Volumes"] {
        if canon.starts_with(root) {
            return true;
        }
    }
    false
}

/* ── Screenshot ──────────────────────────────────────────────────────────── */

#[derive(Serialize)]
pub struct ScreenshotResult {
    pub path: String,
    pub bytes: u64,
}

/// Delete `froglips-screenshot-*.png` files in `dir` older than one hour so
/// repeated default-destination screenshots don't accumulate in the temp dir
/// indefinitely. Best-effort: any IO error is ignored.
async fn gc_old_screenshots(dir: &std::path::Path) {
    let max_age = std::time::Duration::from_secs(3600);
    let now = std::time::SystemTime::now();
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !(name.starts_with("froglips-screenshot-") && name.ends_with(".png")) {
            continue;
        }
        if let Ok(meta) = entry.metadata().await {
            if let Ok(modified) = meta.modified() {
                if now
                    .duration_since(modified)
                    .map(|a| a > max_age)
                    .unwrap_or(false)
                {
                    let _ = tokio::fs::remove_file(entry.path()).await;
                }
            }
        }
    }
}

pub async fn screenshot(out_path: Option<String>) -> Result<ScreenshotResult, String> {
    let io = |e: std::io::Error| err_string(super::fs::classify_io(&e));
    // `screencapture` opens its output path itself, following links. Let it
    // write into the private temp dir and copy the image to a chosen path.
    let dest = match out_path {
        Some(p) => Some(validate_for_write(&p).map_err(err_string)?),
        None => None,
    };
    let dir = std::env::temp_dir();
    // GC stale screenshots before writing a fresh one.
    gc_old_screenshots(&dir).await;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let shot = dir.join(format!("froglips-screenshot-{stamp}.png"));

    // screencapture: -x silent, -t png. No -i (interactive) so it can't hang.
    let status = tokio::process::Command::new("/usr/sbin/screencapture")
        .arg("-x")
        .arg("-t")
        .arg("png")
        .arg(&shot)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io(format!(
            "screencapture exited {status}"
        ))));
    }
    let (path, bytes) = match dest {
        None => {
            let len = tokio::fs::metadata(&shot).await.map(|m| m.len());
            (shot, len.unwrap_or(0))
        }
        Some(dest) => {
            let target = dest.clone();
            let copied = tokio::task::spawn_blocking(move || {
                let image = std::fs::read(&shot);
                let _ = std::fs::remove_file(&shot);
                let image = image?;
                super::snapshot::capture(&target, "screenshot");
                super::safe_io::write(&target, &image, false, 0o666)?;
                Ok(image.len() as u64)
            })
            .await
            .map_err(|e| err_string(ToolError::io(e.to_string())))?
            .map_err(io)?;
            (dest, copied)
        }
    };
    Ok(ScreenshotResult {
        path: path.to_string_lossy().into_owned(),
        bytes,
    })
}

/* ── Tests ───────────────────────────────────────────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;

    /// A secret a password manager marked as private is refused, an ordinary
    /// copy is not. Uses a private pasteboard, never the user's clipboard.
    #[cfg(target_os = "macos")]
    #[test]
    fn private_clipboard_content_is_recognised() {
        use objc2::rc::Retained;
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send};
        use objc2_foundation::{NSArray, NSString};
        let fill = |name: &str, types: &[&str]| unsafe {
            let n = NSString::from_str(name);
            let board: Retained<AnyObject> =
                msg_send![class!(NSPasteboard), pasteboardWithName: &*n];
            let list: Vec<Retained<NSString>> =
                types.iter().map(|t| NSString::from_str(t)).collect();
            let list = NSArray::from_retained_slice(&list);
            let _: isize = msg_send![&*board, clearContents];
            let nil: *const AnyObject = std::ptr::null();
            let _: isize = msg_send![&*board, declareTypes: &*list, owner: nil];
            let text = NSString::from_str("value");
            let utf8 = NSString::from_str("public.utf8-plain-text");
            let _: Bool = msg_send![&*board, setString: &*text, forType: &*utf8];
            board
        };
        let id = std::process::id();
        let secret = format!("froglips-test-private-{id}");
        let plain = format!("froglips-test-plain-{id}");
        let a = fill(
            &secret,
            &["public.utf8-plain-text", "org.nspasteboard.ConcealedType"],
        );
        let b = fill(&plain, &["public.utf8-plain-text"]);
        assert!(pasteboard_is_private(Some(&secret)));
        assert!(!pasteboard_is_private(Some(&plain)));
        unsafe {
            let _: () = msg_send![&*a, releaseGlobally];
            let _: () = msg_send![&*b, releaseGlobally];
        }
    }

    #[test]
    fn applescript_risk_handles_lowercase_byte_length_change() {
        // 'İ' (U+0130) lowercases to 2 chars, shifting byte offsets between the
        // original and the lowercased string. A char like this before
        // "do shell script" must not panic the byte-slice. (regression)
        let script = "-- İ İ İ comment\ndo shell script \"rm -rf /tmp/x\"";
        // Must not panic, and the destructive shell inside is still flagged.
        assert_ne!(classify_applescript_risk(script), "normal");
        // Benign do-shell-script still classifies without panicking.
        let _ = classify_applescript_risk("İ\ndo shell script \"echo hi\"");
    }

    #[test]
    fn applescript_that_drives_other_apps_is_never_normal_risk() {
        for script in [
            "tell application \"Terminal\" to do script \"echo hi\"",
            "tell application \"iTerm\" to create window with default profile",
            "tell application \"Finder\" to open file \"x.command\"",
            "display notification \"done\"",
        ] {
            assert_ne!(classify_applescript_risk(script), "normal", "{script}");
        }
        // The louder labels are kept where they applied before.
        assert_eq!(classify_applescript_risk("empty trash"), "destructive");
        assert_eq!(
            classify_applescript_risk("do shell script \"rm -rf ~\""),
            "destructive"
        );
    }

    #[tokio::test]
    async fn open_path_rejects_relative() {
        let err = open_path_in_editor("relative/file.rs".into(), None)
            .await
            .unwrap_err();
        assert!(err.contains("absolute"), "got: {err}");
    }

    #[tokio::test]
    async fn open_path_rejects_parent_traversal() {
        let err = open_path_in_editor("/tmp/../etc/passwd".into(), None)
            .await
            .unwrap_err();
        // Either the `..` check trips inside resolve_path, or the resulting
        // canonical path falls outside the allowlist — both are acceptable.
        assert!(
            err.contains("..")
                || err.contains("outside")
                || err.contains("restricted")
                || err.contains("not accessible"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn open_path_rejects_nonexistent() {
        let err = open_path_in_editor("/tmp/__froglips_does_not_exist_xyzzy_9999".into(), None)
            .await
            .unwrap_err();
        assert!(
            err.contains("not accessible") || err.contains("No such"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn open_path_rejects_system_dir() {
        // `/etc` exists and canonicalizes, but lives outside the allowlist.
        let err = open_path_in_editor("/etc/hosts".into(), None)
            .await
            .unwrap_err();
        assert!(
            err.contains("outside") || err.contains("restricted"),
            "got: {err}"
        );
    }

    /// A folder under /private/tmp, which citations may open from.
    fn open_dir() -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix("froglips-open-")
            .tempdir_in("/private/tmp")
            .unwrap()
    }

    #[test]
    fn citation_types_match_the_chat_view() {
        let ts = include_str!("../../../src/lib/markdown.ts");
        let line = ts
            .lines()
            .find(|l| l.starts_with("const CITATION_EXTS = "))
            .unwrap();
        let list = line.split('"').nth(1).unwrap();
        assert_eq!(list.split('|').collect::<Vec<_>>(), CITATION_EXTS);
    }

    #[test]
    fn a_plain_source_file_resolves_to_itself() {
        let dir = open_dir();
        let file = dir.path().join("main.rs");
        std::fs::write(&file, "fn main() {}").unwrap();
        let t = resolve_open_target(&file.to_string_lossy()).unwrap();
        assert_eq!(t.path, file.to_string_lossy());
        assert!(!t.redirected);
    }

    #[test]
    fn a_link_shows_the_file_it_points_to() {
        let dir = open_dir();
        let real = dir.path().join("notes.md");
        std::fs::write(&real, "# notes").unwrap();
        let link = dir.path().join("README.md");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let t = resolve_open_target(&link.to_string_lossy()).unwrap();
        assert_eq!(t.path, real.to_string_lossy());
        assert!(t.redirected);
    }

    #[tokio::test]
    async fn only_text_files_open_whatever_a_link_is_called() {
        let dir = open_dir();
        let app = dir.path().join("Tool.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        let script = dir.path().join("run.command");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        let folder = dir.path().join("folder.md");
        std::fs::create_dir(&folder).unwrap();
        for (name, target) in [("a.md", &app), ("b.rs", &script), ("c.md", &folder)] {
            let link = dir.path().join(name);
            if link != *target {
                std::os::unix::fs::symlink(target, &link).unwrap();
            }
            let err = resolve_open_target(&link.to_string_lossy())
                .err()
                .unwrap_or_else(|| panic!("{name} must be refused"));
            assert!(err.contains("not a text or source file"), "{name}: {err}");
            let err = open_path_in_editor(link.to_string_lossy().into(), None)
                .await
                .unwrap_err();
            assert!(err.contains("not a text or source file"), "{name}: {err}");
        }
        let err = resolve_open_target(&folder.to_string_lossy()).unwrap_err();
        assert!(err.contains("not a text or source file"), "{err}");
    }

    #[tokio::test]
    async fn opening_refuses_a_path_that_became_a_link() {
        let dir = open_dir();
        let real = dir.path().join("other.ts");
        std::fs::write(&real, "x").unwrap();
        let link = dir.path().join("shown.ts");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let err = open_path_in_editor(link.to_string_lossy().into(), None)
            .await
            .unwrap_err();
        assert!(err.contains("link"), "{err}");
    }

    #[test]
    fn documents_open_in_a_named_app() {
        let args = |p: &str| show_document_args(std::path::Path::new(p));
        assert_eq!(args("/w/a.md"), ["-t", "/w/a.md"]);
        assert_eq!(args("/w/a.PDF"), ["-b", "com.apple.Preview", "/w/a.PDF"]);
    }

    #[test]
    fn is_open_target_allowed_home_and_tmp() {
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        let home = dirs::home_dir().unwrap();
        let in_home = home.join("Documents");
        if in_home.exists() {
            let canon = std::fs::canonicalize(&in_home).unwrap();
            assert!(is_open_target_allowed(&canon));
        }
        assert!(is_open_target_allowed(std::path::Path::new("/tmp/foo")));
        assert!(is_open_target_allowed(std::path::Path::new(
            "/private/tmp/foo"
        )));
        assert!(!is_open_target_allowed(std::path::Path::new("/etc/passwd")));
        assert!(!is_open_target_allowed(std::path::Path::new(
            "/System/Library"
        )));
    }
}
