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
    reach: super::Reach,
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
    let argv = ["/usr/bin/osascript", "-e", script.as_str()];
    let mut cmd = super::shell::app_scripting_command(&argv, reach);
    super::shell::harden_env(&mut cmd, None);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let timeout = std::time::Duration::from_secs(APPLESCRIPT_TIMEOUT_SECS);
    // capped_output bounds stdout/stderr buffering (concurrent drain + hard cap)
    // so an osascript spewing unbounded output can't OOM the app, and stops
    // every process the script left behind (a `do shell script` with `&`) when
    // it ends, times out or is cancelled.
    let (out, err, exit_code) = match tokio::time::timeout(
        timeout,
        super::shell::capped_output(cmd, MAX_SHELL_OUTPUT, super::cage::Spawn::Scripting),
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
    // Everything else, including other ways to run a command or more script
    // text (`do script`, `run script`, `load script`, `write text`), still
    // drives another app (synthetic input and administrator rights
    // included): never "normal".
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
        // SAFETY: `types` takes no arguments and returns an array of strings, or nil.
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

/// `pbcopy` or `pbpaste`, told that text is UTF-8. An app started from the
/// Finder has no locale set, and they would read and write Mac Roman.
fn pasteboard_command(program: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    cmd.env("LC_CTYPE", "UTF-8")
        .env_remove("LC_ALL")
        .kill_on_drop(true);
    cmd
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
    let cmd = pasteboard_command("/usr/bin/pbpaste");
    // capped_output bounds stdout buffering — clipboard contents are unbounded.
    let (out, _err, code) =
        super::shell::capped_output(cmd, MAX_READ_BYTES, super::cage::Spawn::Direct)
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
    let mut child = pasteboard_command("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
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

/* ── Apps started through LaunchServices ─────────────────────────────────── */

/// The app bundle a launch starts, as the approval window shows it.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct AppTarget {
    /// Where the bundle really is.
    pub path: String,
    /// The first signing authority `codesign` names, when it is signed.
    pub signer: Option<String>,
}

/// How LaunchServices is asked for an app.
#[derive(Debug, Clone)]
enum AppQuery {
    Name(String),
    BundleId(String),
}

/// The bundle LaunchServices finds for `q`, or None.
#[cfg(target_os = "macos")]
fn lookup_app(q: &AppQuery) -> Option<std::path::PathBuf> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;
    autoreleasepool(|_| {
        // SAFETY: documented NSWorkspace class and instance methods with their
        // documented argument and return types; each result may be nil.
        unsafe {
            let ws: Option<Retained<AnyObject>> = msg_send![class!(NSWorkspace), sharedWorkspace];
            let ws = ws?;
            let path: Option<Retained<NSString>> = match q {
                AppQuery::Name(n) => {
                    let n = NSString::from_str(n);
                    msg_send![&*ws, fullPathForApplication: &*n]
                }
                AppQuery::BundleId(id) => {
                    let id = NSString::from_str(id);
                    let url: Option<Retained<AnyObject>> =
                        msg_send![&*ws, URLForApplicationWithBundleIdentifier: &*id];
                    match url {
                        Some(u) => msg_send![&*u, path],
                        None => None,
                    }
                }
            };
            path.map(|p| std::path::PathBuf::from(p.to_string()))
        }
    })
}

#[cfg(not(target_os = "macos"))]
fn lookup_app(_q: &AppQuery) -> Option<std::path::PathBuf> {
    None
}

/// The bundle id of the app the user chose to edit plain text with (what
/// `open -t` starts), TextEdit when none is set.
#[cfg(target_os = "macos")]
fn text_editor_id() -> String {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultRoleHandlerForContentType(
            content_type: CFStringRef,
            role: u32,
        ) -> CFStringRef;
    }
    const ROLES_EDITOR: u32 = 0x0000_0004;
    let plain = CFString::from_static_string("public.plain-text");
    // SAFETY: a documented LaunchServices function; the result follows the
    // Copy rule (owned, or NULL), so it is wrapped under the create rule.
    let id = unsafe {
        LSCopyDefaultRoleHandlerForContentType(plain.as_concrete_TypeRef(), ROLES_EDITOR)
    };
    if id.is_null() {
        return "com.apple.TextEdit".into();
    }
    // SAFETY: not NULL, and owned by us (the Copy rule).
    unsafe { CFString::wrap_under_create_rule(id) }.to_string()
}

#[cfg(not(target_os = "macos"))]
fn text_editor_id() -> String {
    "com.apple.TextEdit".into()
}

/// The bundle id of the user's web browser, Safari when none is set.
#[cfg(target_os = "macos")]
fn browser_id() -> String {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(scheme: CFStringRef) -> CFStringRef;
    }
    let http = CFString::from_static_string("http");
    // SAFETY: a documented LaunchServices function; the result follows the
    // Copy rule (owned, or NULL), so it is wrapped under the create rule.
    let id = unsafe { LSCopyDefaultHandlerForURLScheme(http.as_concrete_TypeRef()) };
    if id.is_null() {
        return "com.apple.Safari".into();
    }
    // SAFETY: not NULL, and owned by us (the Copy rule).
    unsafe { CFString::wrap_under_create_rule(id) }.to_string()
}

#[cfg(not(target_os = "macos"))]
fn browser_id() -> String {
    "com.apple.Safari".into()
}

/// Where the app bundle `bundle` really is, when that is a place the shell
/// cage may not write (the system's folders, `/Applications`,
/// `~/Applications`, Homebrew's prefix and the like): no command the agent
/// ran can have made or changed it. Otherwise why it is not started.
pub(crate) fn launchable_app(
    bundle: &std::path::Path,
    rows: &crate::security_manifest::ProtectedRows,
) -> Result<std::path::PathBuf, String> {
    let real = std::fs::canonicalize(bundle)
        .map_err(|e| format!("{} could not be read: {e}", bundle.display()))?;
    let is_bundle = real
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("app"))
        && real.is_dir();
    if !is_bundle {
        return Err(format!("{} is not an app bundle", real.display()));
    }
    if !rows.cage_blocks_write(&real) {
        return Err(format!(
            "the app is at {}, outside the folders apps are installed in, where commands \
             the agent runs may write, so it was not started. The user can open it \
             themselves, or move it to Applications.",
            real.display()
        ));
    }
    Ok(real)
}

/// The bundle LaunchServices finds for `q`, checked by [`launchable_app`].
async fn find_launchable(q: AppQuery) -> Result<std::path::PathBuf, String> {
    let missing = match &q {
        AppQuery::Name(n) => format!("no app named {n} was found"),
        AppQuery::BundleId(id) => format!("no app with the id {id} was found"),
    };
    let found = tokio::task::spawn_blocking(move || lookup_app(&q))
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    let Some(found) = found else {
        return Err(err_string(ToolError::NotFound { message: missing }));
    };
    launchable_app(&found, &crate::security_manifest::protected_rows())
        .map_err(|message| err_string(ToolError::Protected { message }))
}

/// The first signing authority `codesign` names for `bundle`, None when it is
/// not signed or could not be checked.
async fn app_signer(bundle: &std::path::Path) -> Option<String> {
    let mut cmd = tokio::process::Command::new("/usr/bin/codesign");
    cmd.args(["-dv", "--verbose=2"])
        .arg(bundle)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let (_out, err, code) = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        super::shell::capped_output(cmd, 64 * 1024, super::cage::Spawn::Direct),
    )
    .await
    .ok()?
    .ok()?;
    if code != 0 {
        return None;
    }
    String::from_utf8_lossy(&err)
        .lines()
        .find_map(|l| l.strip_prefix("Authority="))
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
}

/// Refuse a name that is not a plain app name (no paths, no options).
fn check_app_name(name: &str) -> Result<(), String> {
    static APP_RE: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| crate::fixed::fixed_regex!(r"^[A-Za-z0-9 ._-]+$"));
    if name.is_empty() || name.len() > 128 || !APP_RE.is_match(name) {
        return Err(err_string(ToolError::invalid(
            "app name has illegal characters",
        )));
    }
    Ok(())
}

/// Which bundle [`open_app`] would start for `name` now, and who signed it.
/// Starts nothing.
pub async fn resolve_app(name: String) -> Result<AppTarget, String> {
    check_app_name(&name)?;
    let real = find_launchable(AppQuery::Name(name)).await?;
    let signer = app_signer(&real).await;
    Ok(AppTarget {
        path: real.to_string_lossy().into_owned(),
        signer,
    })
}

/// Start the app bundle at `app` (checked), handing it `args`.
async fn launch(app: &std::path::Path, args: &[&std::ffi::OsStr]) -> Result<(), String> {
    let status = tokio::process::Command::new("/usr/bin/open")
        .arg("-a")
        .arg(app)
        .args(args)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io(format!(
            "open -a {} exited {status}",
            app.display()
        ))));
    }
    Ok(())
}

/// Start the app named `name`: the bundle [`resolve_app`] shows, by its path.
/// Returns that path.
pub async fn open_app(name: String) -> Result<String, String> {
    check_app_name(&name)?;
    let real = find_launchable(AppQuery::Name(name)).await?;
    launch(&real, &[]).await?;
    Ok(real.to_string_lossy().into_owned())
}

/* ── Notifications ───────────────────────────────────────────────────────── */

pub async fn show_notification(title: String, body: String) -> Result<(), String> {
    if title.len() > 2048 || body.len() > 2048 {
        return Err(err_string(ToolError::invalid("notification text too long")));
    }
    // Reject NULs outright: an argument can't contain them and the spawn
    // would error in a less clear way.
    if title.contains('\0') || body.contains('\0') {
        return Err(err_string(ToolError::invalid(
            "notification text may not contain NUL",
        )));
    }
    let status = notification_command(&title, &body)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io("osascript failed")));
    }
    Ok(())
}

/// The `osascript` run for one notification. The script is a constant and the
/// text reaches it only as arguments, so it is never read as script. Arguments
/// stay UTF-8, where `system attribute` would read Mac Roman; `--` keeps a
/// title that starts with `-` from being read as an option.
fn notification_command(title: &str, body: &str) -> tokio::process::Command {
    const SCRIPT: &str = "on run argv\n\
        display notification (item 2 of argv) with title (item 1 of argv)\n\
        end run";
    let mut cmd = tokio::process::Command::new("/usr/bin/osascript");
    cmd.args(["-e", SCRIPT, "--", title, body])
        .kill_on_drop(true);
    cmd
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
    // A place that may not be opened gets one answer, whether or not
    // anything is there.
    let refusal = |place: &std::path::Path| {
        (!is_open_target_allowed(place)).then(|| ToolError::Protected {
            message: "path is outside user-writable areas".into(),
        })
    };
    let resolved = super::fs::resolve_path(path, true)
        .map_err(|e| err_string(super::fs::unresolved(path, e, refusal, ToolError::invalid)))?;
    if let Some(refused) = refusal(&resolved) {
        return Err(err_string(refused));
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
    let asked = super::fs::expand_path(path).ok();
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

/// The app that shows `path`: Preview for a PDF, the plain-text editor
/// otherwise. Named, so macOS does not pick one by the file's type,
/// permissions or attributes.
fn document_app(path: &std::path::Path) -> String {
    let is_pdf = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if is_pdf {
        "com.apple.Preview".into()
    } else {
        text_editor_id()
    }
}

/// Show a checked file: PDFs in Preview, everything else in the default text
/// editor, each started from a place [`launchable_app`] accepts.
pub(crate) async fn show_document(path: &std::path::Path) -> Result<(), String> {
    let app = find_launchable(AppQuery::BundleId(document_app(path))).await?;
    launch(&app, &[path.as_os_str()]).await
}

/* ── Show the user a finished result ─────────────────────────────────────── */

/// What shows a finished file to the user.
#[derive(Debug, PartialEq, Clone, Copy)]
enum ShownIn {
    Browser,
    Preview,
    Player,
    TextEditor,
    /// Selected in a Finder window, not opened: folders, apps, scripts macOS
    /// would run and every type not listed.
    Finder,
}

fn shown_in(path: &std::path::Path, is_file: bool) -> ShownIn {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !is_file {
        return ShownIn::Finder;
    }
    match ext.as_str() {
        "html" | "htm" | "svg" => ShownIn::Browser,
        "pdf" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "tif" | "tiff" | "bmp" => {
            ShownIn::Preview
        }
        "mp3" | "m4a" | "wav" | "aif" | "aiff" | "mp4" | "m4v" | "mov" => ShownIn::Player,
        "txt" | "csv" | "tsv" | "log" | "xml" => ShownIn::TextEditor,
        e if CITATION_EXTS.contains(&e) => ShownIn::TextEditor,
        _ => ShownIn::Finder,
    }
}

/// What [`open_result`] opened, and with which app.
#[derive(Serialize, Debug)]
pub struct Opened {
    pub opened: String,
    pub with: String,
}

/// The checks before a finished file is shown: one the file tools may read,
/// named by its real path (no link on the way inside the workspace).
fn check_result_file(path: &str) -> Result<(std::path::PathBuf, ShownIn), String> {
    let real = super::fs::validate_for_read(path).map_err(err_string)?;
    super::fs::refuse_link_on_route(path, true).map_err(err_string)?;
    let is_file = std::fs::symlink_metadata(&real).is_ok_and(|m| m.is_file());
    let how = shown_in(&real, is_file);
    Ok((real, how))
}

/// Show the user a finished file, or a web app running on this Mac, in their
/// own apps. The app is named by the file's type here, so macOS does not pick
/// one by the file's permissions or attributes, and nothing the agent made is
/// started as a program.
pub async fn open_result(path: Option<String>, url: Option<String>) -> Result<Opened, String> {
    match (path, url) {
        (Some(path), None) => {
            let (real, how) = check_result_file(&path)?;
            let app = match how {
                ShownIn::Browser => browser_id(),
                ShownIn::Preview => "com.apple.Preview".into(),
                ShownIn::Player => "com.apple.QuickTimePlayerX".into(),
                ShownIn::TextEditor => text_editor_id(),
                ShownIn::Finder => {
                    reveal(&real).await?;
                    return Ok(Opened {
                        opened: real.to_string_lossy().into_owned(),
                        with: "Finder (shown in its folder, not opened)".into(),
                    });
                }
            };
            show_in(app, real.as_os_str()).await
        }
        (None, Some(url)) => {
            let url = super::web::agent_url(&url)?;
            let port = super::web::local_app_port(&url)?;
            if !crate::net::answers_on_this_mac(url.host_str().unwrap_or(""), port).await {
                return Err(err_string(ToolError::io(format!(
                    "nothing answered at {url}, so it was not opened. Start the web app first \
                     (task_create keeps it running)"
                ))));
            }
            show_in(browser_id(), std::ffi::OsStr::new(url.as_str())).await
        }
        _ => Err(err_string(ToolError::invalid(
            "give either path (a file or folder) or url (a web app on this Mac)",
        ))),
    }
}

/// Open `what` with the app `bundle_id`.
async fn show_in(bundle_id: String, what: &std::ffi::OsStr) -> Result<Opened, String> {
    let app = find_launchable(AppQuery::BundleId(bundle_id)).await?;
    launch(&app, &[what]).await?;
    Ok(Opened {
        opened: what.to_string_lossy().into_owned(),
        with: app
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
    })
}

/// Select `path` in a Finder window.
async fn reveal(path: &std::path::Path) -> Result<(), String> {
    let status = tokio::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(path)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))?;
    if !status.success() {
        return Err(err_string(ToolError::io(format!(
            "open -R exited {status}"
        ))));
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
    /// What to know about where the image is, when it was not saved to a
    /// path the caller gave.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub(super) const SCREENCAPTURE: &str = "/usr/sbin/screencapture";
/// The largest capture that is read back.
const MAX_CAPTURE_BYTES: usize = 512 * 1024 * 1024;
/// The folder in the app's state folder that keeps captures taken without a
/// path to save them to. Sandboxed commands and the file tools cannot read it.
const KEPT_CAPTURES: &str = "screenshots";
/// How long such a capture is kept.
const KEPT_CAPTURE_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
const CAPTURE_PREFIX: &str = "froglips-screenshot-";
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

const KEPT_NOTE: &str = "Kept for an hour in Froglips' own folder, which commands and the file \
tools cannot read. To use the image, take the screenshot again with out_path set to a file in \
the workspace.";

/// Capture the main display as a PNG with `program` (`screencapture`),
/// scaled down so its longer edge is at most `max_edge` pixels when given.
/// `program` opens its output path itself and follows links, so the image is
/// made in a new folder of the app's own that sandboxed commands can neither
/// read nor write, read back once as a regular file and removed. The error
/// is a plain sentence.
pub(super) async fn capture_png(
    program: &std::path::Path,
    max_edge: Option<u32>,
) -> Result<Vec<u8>, String> {
    use crate::staging::{Place, Stage};
    let blocking = |e: tokio::task::JoinError| e.to_string();
    let stage = tokio::task::spawn_blocking(|| Stage::new(Place::Private, "capture"))
        .await
        .map_err(blocking)?
        .map_err(|e| format!("no folder for the capture: {e}"))?;
    let name = std::path::Path::new("screen.png");
    let shot = stage.path().join(name);

    // -x silent, -t png. No -i (interactive), so it never waits for a selection.
    let status = tokio::process::Command::new(program)
        .arg("-x")
        .arg("-t")
        .arg("png")
        .arg(&shot)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| format!("screencapture failed: {e}"))?;
    if !status.success() {
        return Err(format!("screencapture exited {status}"));
    }
    if let Some(edge) = max_edge {
        // Best effort: without sips the capture keeps its full size.
        let _ = tokio::process::Command::new("/usr/bin/sips")
            .arg("-Z")
            .arg(edge.to_string())
            .arg(&shot)
            .kill_on_drop(true)
            .status()
            .await;
    }
    let image = tokio::task::spawn_blocking(move || stage.read(name, MAX_CAPTURE_BYTES))
        .await
        .map_err(blocking)?
        .map_err(|e| format!("the capture could not be read: {e}"))?;
    if !image.starts_with(PNG_SIGNATURE) {
        return Err("the capture is not a PNG image".to_string());
    }
    Ok(image)
}

/// Whether `name` is a capture kept by [`keep_capture`].
fn is_kept_capture(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .is_some_and(|n| n.starts_with(CAPTURE_PREFIX) && n.ends_with(".png"))
}

/// Remove the kept captures in `dir` older than `max_age`. Best effort.
fn remove_old_captures(dir: &std::path::Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        if !is_kept_capture(&entry.file_name()) {
            continue;
        }
        // The entry's own age: a link is not followed.
        let old = std::fs::symlink_metadata(entry.path())
            .and_then(|m| m.modified())
            .ok()
            .and_then(|at| now.duration_since(at).ok())
            .is_some_and(|age| age > max_age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Keep `image` in the app's own folder and return where it is.
fn keep_capture(image: &[u8]) -> std::io::Result<std::path::PathBuf> {
    let dir = crate::staging::private_folder(KEPT_CAPTURES)?;
    remove_old_captures(&dir, KEPT_CAPTURE_AGE);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut tag = [0u8; 4];
    getrandom::getrandom(&mut tag).map_err(|e| std::io::Error::other(e.to_string()))?;
    let tag: String = tag.iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("{CAPTURE_PREFIX}{stamp}-{tag}.png"));
    super::safe_io::write(&path, image, true, 0o600)?;
    Ok(path)
}

/// When the app starts: remove kept captures past their hour, and captures
/// an earlier version left in the temporary folder, where sandboxed commands
/// can read them.
pub fn sweep_captures_at_start() {
    if let Ok(dir) = crate::staging::private_folder_path(KEPT_CAPTURES) {
        remove_old_captures(&dir, KEPT_CAPTURE_AGE);
    }
    remove_old_captures(&std::env::temp_dir(), std::time::Duration::ZERO);
}

pub async fn screenshot(out_path: Option<String>) -> Result<ScreenshotResult, String> {
    #[cfg(target_os = "macos")]
    super::computer::check_screen_permission().map_err(|e| err_string(ToolError::io(e)))?;
    screenshot_with(std::path::Path::new(SCREENCAPTURE), out_path).await
}

async fn screenshot_with(
    program: &std::path::Path,
    out_path: Option<String>,
) -> Result<ScreenshotResult, String> {
    // Checked before anything is captured.
    let dest = match out_path {
        Some(p) => Some(validate_for_write(&p).map_err(err_string)?),
        None => None,
    };
    let image = capture_png(program, None)
        .await
        .map_err(|e| err_string(ToolError::io(e)))?;
    save_capture(image, dest).await
}

/// Write a capture to `dest` the way the file tools write. With no `dest` it
/// is kept in the app's own folder instead.
async fn save_capture(
    image: Vec<u8>,
    dest: Option<std::path::PathBuf>,
) -> Result<ScreenshotResult, String> {
    let io = |e: std::io::Error| err_string(super::fs::classify_io(&e));
    let bytes = image.len() as u64;
    let note = dest.is_none().then(|| KEPT_NOTE.to_string());
    let path = tokio::task::spawn_blocking(move || match dest {
        Some(target) => {
            super::snapshot::capture(&target, "screenshot");
            super::safe_io::write(&target, &image, false, 0o666)?;
            Ok(target)
        }
        None => keep_capture(&image),
    })
    .await
    .map_err(|e| err_string(ToolError::io(e.to_string())))?
    .map_err(io)?;
    Ok(ScreenshotResult {
        path: path.to_string_lossy().into_owned(),
        bytes,
        note,
    })
}

/* ── Tests ───────────────────────────────────────────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    /// Stand-in for `screencapture`: a script given `-x -t png <path>`, with
    /// the path in `$out`.
    fn fake_capture(dir: &Path, body: &str) -> PathBuf {
        let p = dir.join("fake-screencapture");
        std::fs::write(&p, format!("#!/bin/sh\nout=\"$4\"\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    /// Writes a small PNG-shaped file to `$out`.
    const WRITE_PNG: &str = r#"printf '\211PNG\r\n\032\npixels' > "$out""#;

    fn png() -> Vec<u8> {
        [PNG_SIGNATURE, b"pixels"].concat()
    }

    fn temp() -> (tempfile::TempDir, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(t.path()).unwrap();
        (t, dir)
    }

    /// The capture program is pointed at a new folder inside the app's own
    /// staging folder, never the temporary folder, and the folder is gone
    /// once the image is read.
    #[tokio::test]
    async fn a_capture_is_made_in_the_apps_own_folder_and_removed() {
        let (_t, dir) = temp();
        let record = dir.join("asked");
        let tool = fake_capture(
            &dir,
            &format!("echo \"$out\" > '{}'\n{WRITE_PNG}", record.display()),
        );
        let image = capture_png(&tool, None).await.unwrap();
        assert_eq!(image, png());
        let asked = PathBuf::from(std::fs::read_to_string(&record).unwrap().trim());
        let folder = asked.parent().unwrap();
        let staging = crate::staging::private_folder("staging").unwrap();
        assert_eq!(folder.parent(), Some(staging.as_path()), "{asked:?}");
        let name = folder.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.contains("-capture-"), "{name}");
        assert!(!folder.exists());
    }

    /// Whatever is put where the capture should be, only a regular file that
    /// is a PNG image is read back: a link to another file is not followed.
    #[tokio::test]
    async fn only_a_real_image_is_read_back() {
        let (_t, dir) = temp();
        let secret = dir.join("secret");
        std::fs::write(&secret, "dummy-secret-text").unwrap();
        let link_to_text = format!("ln -s '{}' \"$out\"", secret.display());
        let image = dir.join("other.png");
        std::fs::write(&image, png()).unwrap();
        let link_to_image = format!("ln -s '{}' \"$out\"", image.display());
        for (body, says) in [
            (link_to_text.as_str(), "could not be read"),
            (link_to_image.as_str(), "could not be read"),
            ("mkdir \"$out\"", "could not be read"),
            ("printf 'dummy-secret-text' > \"$out\"", "not a PNG image"),
            ("exit 0", "could not be read"),
            ("exit 3", "screencapture exited"),
        ] {
            let tool = fake_capture(&dir, body);
            let err = capture_png(&tool, None).await.unwrap_err();
            assert!(err.contains(says), "{body}: {err}");
            assert!(!err.contains("dummy-secret-text"), "{body}: {err}");
        }
    }

    /// With no path to save to, the image is kept in the app's own folder,
    /// readable by this user only, and the result says so; kept images past
    /// their hour are removed.
    #[tokio::test]
    async fn a_capture_without_a_path_is_kept_in_the_apps_own_folder() {
        let kept = crate::staging::private_folder(KEPT_CAPTURES).unwrap();
        let old = kept.join(format!("{CAPTURE_PREFIX}1-old.png"));
        let other = kept.join("notes.txt");
        for p in [&old, &other] {
            std::fs::write(p, "x").unwrap();
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - 2 * KEPT_CAPTURE_AGE)
                .unwrap();
        }
        let (_t, dir) = temp();
        let tool = fake_capture(&dir, WRITE_PNG);
        let r = screenshot_with(&tool, None).await.unwrap();
        let path = PathBuf::from(&r.path);
        assert_eq!(path.parent(), Some(kept.as_path()));
        assert_eq!(std::fs::read(&path).unwrap(), png());
        assert_eq!(r.bytes, png().len() as u64);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert!(r.note.is_some_and(|n| n.contains("cannot read")));
        assert!(!old.exists());
        assert!(other.exists());
        let _ = std::fs::remove_file(path);
    }

    /// With a checked path, the image is written there and nothing is kept.
    #[test]
    fn a_capture_with_a_path_is_written_there() {
        let _g = crate::agent::workspace::WS_TEST_LOCK.lock();
        let (_t, dir) = temp();
        let dest = dir.join("shot.png");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let r = rt
            .block_on(save_capture(png(), Some(dest.clone())))
            .unwrap();
        assert_eq!(r.path, dest.to_string_lossy());
        assert!(r.note.is_none());
        assert_eq!(std::fs::read(&dest).unwrap(), png());
        // A link where the image should go is not written through.
        let target = dir.join("target");
        std::fs::write(&target, "kept").unwrap();
        let link = dir.join("link.png");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(rt.block_on(save_capture(png(), Some(link))).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "kept");
    }

    #[test]
    fn captures_left_in_a_temporary_folder_are_removed_whatever_their_age() {
        let (_t, dir) = temp();
        let left = dir.join(format!("{CAPTURE_PREFIX}1766000000000.png"));
        let other = dir.join("froglips-screenshot.txt");
        std::fs::write(&left, "x").unwrap();
        std::fs::write(&other, "x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        remove_old_captures(&dir, std::time::Duration::ZERO);
        assert!(!left.exists());
        assert!(other.exists());
    }

    /// A secret a password manager marked as private is refused, an ordinary
    /// copy is not. Uses a private pasteboard, never the user's clipboard.
    #[cfg(target_os = "macos")]
    #[test]
    fn clipboard_commands_say_the_text_is_utf8() {
        let cmd = pasteboard_command("/usr/bin/pbcopy");
        let envs: Vec<_> = cmd.as_std().get_envs().collect();
        assert!(envs.contains(&("LC_CTYPE".as_ref(), Some("UTF-8".as_ref()))));
        assert!(envs.contains(&("LC_ALL".as_ref(), None)));
    }

    #[test]
    fn notification_text_is_passed_as_arguments() {
        let cmd = notification_command("-café", "a \"b\" — ✓");
        let args: Vec<_> = cmd.as_std().get_args().collect();
        assert_eq!(args[args.len() - 3..], ["--", "-café", "a \"b\" — ✓"]);
        assert!(!args[1].to_string_lossy().contains("system attribute"));
    }

    #[test]
    fn private_clipboard_content_is_recognised() {
        use objc2::rc::Retained;
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send};
        use objc2_foundation::{NSArray, NSString};
        // SAFETY: documented NSPasteboard methods, with the arguments they take.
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
        // SAFETY: takes no arguments; both clipboards are this test's own.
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

    /// Nothing that macOS would run is opened: it is shown in Finder.
    #[test]
    fn each_type_of_result_has_its_app() {
        let how = |n: &str| shown_in(std::path::Path::new(n), true);
        for (n, app) in [
            ("/w/index.html", ShownIn::Browser),
            ("/w/logo.SVG", ShownIn::Browser),
            ("/w/a.pdf", ShownIn::Preview),
            ("/w/a.png", ShownIn::Preview),
            ("/w/a.mp4", ShownIn::Player),
            ("/w/a.py", ShownIn::TextEditor),
            ("/w/README.md", ShownIn::TextEditor),
            ("/w/data.csv", ShownIn::TextEditor),
            ("/w/run.command", ShownIn::Finder),
            ("/w/x.app", ShownIn::Finder),
            ("/w/x.dmg", ShownIn::Finder),
            ("/w/x.pkg", ShownIn::Finder),
            ("/w/x.workflow", ShownIn::Finder),
            ("/w/x.scpt", ShownIn::Finder),
            ("/w/x.terminal", ShownIn::Finder),
            ("/w/x.webloc", ShownIn::Finder),
            ("/w/x.zip", ShownIn::Finder),
            ("/w/program", ShownIn::Finder),
        ] {
            assert_eq!(how(n), app, "{n}");
        }
        assert_eq!(
            shown_in(std::path::Path::new("/w/index.html"), false),
            ShownIn::Finder
        );
    }

    #[test]
    fn a_result_is_checked_before_it_is_shown() {
        let _g = super::super::workspace::WS_TEST_LOCK.lock();
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        super::super::workspace::set_root_for_tests(Some(root.to_string_lossy().into())).unwrap();
        let away = tempfile::tempdir().unwrap();
        let away = std::fs::canonicalize(away.path()).unwrap();
        std::fs::write(root.join("index.html"), "x").unwrap();
        std::fs::write(root.join(".env"), "x").unwrap();
        std::fs::write(away.join("other.html"), "x").unwrap();
        std::os::unix::fs::symlink(root.join("index.html"), root.join("link.html")).unwrap();
        std::os::unix::fs::symlink(away.join("other.html"), root.join("out.html")).unwrap();
        let check = |p: std::path::PathBuf| check_result_file(&p.to_string_lossy());
        assert_eq!(
            check(root.join("index.html")).unwrap(),
            (root.join("index.html"), ShownIn::Browser)
        );
        assert_eq!(check(root.clone()).unwrap().1, ShownIn::Finder);
        for p in [
            root.join("gone.html"),
            root.join(".env"),
            root.join("link.html"),
            root.join("out.html"),
            away.join("other.html"),
        ] {
            assert!(check(p.clone()).is_err(), "{}", p.display());
        }
        super::super::workspace::set_root_for_tests(None).unwrap();
    }

    /// Only a web app that is running on this Mac opens by address.
    #[tokio::test]
    async fn an_address_is_shown_only_for_a_running_local_app() {
        for url in [
            "https://example.com/",
            "http://localhost:11434/",
            "http://192.168.1.1/",
            "file:///etc/hosts",
        ] {
            assert!(open_result(None, Some(url.into())).await.is_err(), "{url}");
        }
        let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let err = open_result(None, Some(format!("http://localhost:{port}/")))
            .await
            .unwrap_err();
        assert!(err.contains("nothing answered"), "{err}");
        assert!(open_result(None, None).await.is_err());
        assert!(
            open_result(Some("/w".into()), Some("http://localhost/".into()))
                .await
                .is_err()
        );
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
        let app = |p: &str| document_app(std::path::Path::new(p));
        assert_eq!(app("/w/a.PDF"), "com.apple.Preview");
        let editor = app("/w/a.md");
        assert!(!editor.is_empty() && !editor.contains('/'), "{editor}");
    }

    #[test]
    fn apps_start_only_from_places_commands_cannot_write() {
        let t = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(t.path()).unwrap();
        let home = base.join("h");
        let installed = home.join("Applications/Real.app");
        let planted = base.join("project/build/Fake.app");
        std::fs::create_dir_all(installed.join("Contents")).unwrap();
        std::fs::create_dir_all(planted.join("Contents")).unwrap();
        std::fs::create_dir_all(home.join("Desktop")).unwrap();
        let shortcut = home.join("Desktop/Shortcut.app");
        std::os::unix::fs::symlink(&planted, &shortcut).unwrap();
        let rows =
            |home: &std::path::Path| crate::security_manifest::ProtectedRows::for_home(Some(home));
        let now = rows(&home);
        // The system's apps and the user's own Applications folder.
        let calculator = std::path::Path::new("/System/Applications/Calculator.app");
        if calculator.exists() {
            assert_eq!(launchable_app(calculator, &now).unwrap(), calculator);
        }
        assert_eq!(launchable_app(&installed, &now).unwrap(), installed);
        // A bundle a command could have written, also reached through a link,
        // is not started; the message names where it really is.
        for bundle in [&planted, &shortcut] {
            let err = launchable_app(bundle, &now).unwrap_err();
            assert!(
                err.contains(&planted.to_string_lossy().into_owned()),
                "{err}"
            );
            assert!(err.contains("not started"), "{err}");
        }
        assert!(launchable_app(&home.join("Applications"), &now)
            .unwrap_err()
            .contains("not an app bundle"));
        // A link the user put in an app folder makes the cage protect its
        // target, which then starts by its real path.
        std::os::unix::fs::symlink(&planted, home.join("Applications/Linked.app")).unwrap();
        let linked = launchable_app(&home.join("Applications/Linked.app"), &rows(&home));
        assert_eq!(linked.unwrap(), planted);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_app_is_found_by_name_with_its_signer() {
        let found = resolve_app("Calculator".into()).await.unwrap();
        assert!(found.path.ends_with("/Calculator.app"), "{found:?}");
        assert!(found.path.starts_with("/System/"), "{found:?}");
        assert!(found.signer.is_some(), "{found:?}");
        let missing = format!("NoSuchApp{}", std::process::id());
        let err = resolve_app(missing).await.unwrap_err();
        assert!(err.contains("no app named"), "{err}");
        for bad in ["", "../Calculator", "/System/Applications/Calculator.app"] {
            let err = resolve_app(bad.into()).await.unwrap_err();
            assert!(err.contains("illegal characters"), "{bad}: {err}");
        }
        // The document viewer is found by its id the same way.
        let preview = find_launchable(AppQuery::BundleId("com.apple.Preview".into()))
            .await
            .unwrap();
        assert!(preview.starts_with("/System/"), "{preview:?}");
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
