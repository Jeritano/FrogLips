//! Agent tooling commands: filesystem, shell, web, git, system, code, browser,
//! filesystem watcher, task queue, ask-user, policy, RAG, and audit log.

use super::{blocking, MAX_RAG_NAME_LEN, MAX_RAG_QUERY_LEN};
use crate::{agent, agent_audit, approval, ask_user, policy, rag, task_queue};

/* ── Dangerous-tool capability gate ──────────────────────────────────────────
 * Dangerous tool commands take a single-use, short-TTL `approval` token. The
 * frontend mints one via `mint_tool_approval` only after the user confirms in
 * the dangerous-tool modal, then passes it through. This backstops the
 * frontend gate against accidental bypass / refactor drift — a new call site
 * that forgets to mint fails closed. It is NOT a defense against a fully
 * compromised renderer (the webview could mint its own token); that is an
 * inherent Tauri trust limit. See `approval.rs`. */

/// Payload that the frontend passes alongside a `mint_tool_approval` call so
/// the resulting token is bound not just to the tool name but to the exact
/// arguments the user confirmed. A token approved for `write_file("a.txt")`
/// must not be silently spendable on `write_file("~/.bashrc")`. Each
/// dangerous tool family has its own payload shape; the unused fields
/// default to `None`.
///
/// `tag` is a frontend-supplied tag — currently unused by the binding but
/// reserved so the renderer can disambiguate two different intents that
/// happen to share the same payload (e.g. an undo-vs-redo). It is NOT
/// trusted as a security boundary; the payload is the boundary.
#[derive(Debug, Default, serde::Deserialize)]
pub struct ApprovalPayload {
    pub command: Option<String>,
    pub path: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub url: Option<String>,
    pub pid: Option<i32>,
    pub signal: Option<String>,
    /// Kill: when the process the approval named started.
    pub started: Option<String>,
    pub text: Option<String>,
    pub bundle_id: Option<String>,
    pub script: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub mcp_command: Option<String>,
    pub mcp_args: Option<Vec<String>>,
    pub mcp_env_keys: Option<Vec<String>>,
    pub mcp_server: Option<String>,
    pub mcp_tool: Option<String>,
    /// HTTP request parts shown in the confirmation (with `url` and `body`).
    pub method: Option<String>,
    pub headers: Option<std::collections::HashMap<String, String>>,
    pub query: Option<std::collections::HashMap<String, String>>,
    /// Shell, code and AppleScript: the person approved running this call
    /// without the shell sandbox.
    pub unsandboxed: Option<bool>,
    /// Shell: a person approved this exact command in the approval dialog.
    pub asked: Option<bool>,
    /// Shell and code: the person approved that this call may use Ollama's API.
    pub use_ollama: Option<bool>,
    /// Shell, code and background tasks: the run has Full access.
    pub full_access: Option<bool>,
    /// Shell: nobody was asked, because the command only reads.
    pub read_only: Option<bool>,
    /// Deletes: the file goes to the Trash.
    pub to_trash: Option<bool>,
    /// Page loads: the person approved this address of a web app on this Mac.
    pub local_app: Option<bool>,
    /// File writes: the person approved creating the `.env` files among them.
    pub new_env: Option<bool>,
    /// The content of each file, when it is part of what was approved.
    pub contents: Option<Vec<String>>,
}

/// Mint a single-use approval token bound to `tool`. Wired from the frontend's
/// post-confirmation path; the returned string is passed to the matching
/// dangerous command as its `approval` argument.
///
/// Each dangerous tool family declares the subset of `payload` fields it
/// requires; the token is bound to a SHA-256 of those fields' canonical
/// serialization so the approval is non-transferable across argument
/// changes. New families MUST be added to `binding_for()` and to the matching
/// command's `consume_with_binding` call site (compile-time fail-closed: a
/// command that opts in but forgets the matching consume side will reject
/// every token).
///
/// `payload` is optional for backwards compat: tool names not listed in
/// `binding_for` mint an unbound token via `approval::mint`.
#[tauri::command]
pub fn mint_tool_approval(
    tool: String,
    payload: Option<ApprovalPayload>,
) -> Result<String, String> {
    let p = payload.unwrap_or_default();
    match binding_for(&tool, &p) {
        Some(fp) => approval::mint_with_binding(&tool, &fp),
        None => approval::mint(&tool),
    }
}

/// SHA-256 hex of a canonical, separator-collision-proof encoding of the
/// payload fields the tool cares about. Each field is length-prefixed so
/// a value containing the separator can never collide with a different
/// field split (sec re-review M-NEW-1).
///
/// Encoding shape: `&lt;len&gt;:&lt;name&gt;=&lt;value&gt;\x1f` repeated for each field,
/// where `len` is the byte length of `value`. A field whose value contains
/// `\x1f` is fully captured because the parser reads exactly `len` bytes.
/// `\x1f` between fields is just a visual separator; the length-prefix is
/// the actual boundary.
pub(crate) fn binding_for(tool: &str, p: &ApprovalPayload) -> Option<String> {
    match tool {
        // task_create backgrounds the same `sh -c` execution as
        // agent_run_shell, so it binds to the exact command string too.
        //
        // INVARIANT (sec audit round 2): `ShellOpts.env` is deliberately NOT in
        // the agent tool schema (src/lib/agent-loop/tools.ts) and is invisible
        // to the confirmation modal, so it is intentionally omitted from this
        // binding. If `env` (or a non-validated `cwd`) is ever exposed to the
        // model, it MUST be folded in here (sorted key=value for env) so a
        // minted token can't be swapped to a different environment after the
        // user approves. `cwd` today is re-validated against the read gate at
        // exec time (shell.rs), so a swap can't escape confinement.
        "agent_run_shell" | "task_create" => Some(code_binding(
            &[("command", p.command.as_deref().unwrap_or(""))],
            p,
        )),
        // Code sandbox binds to BOTH language + code so neither can be swapped
        // after approval. Mirrors agent_run_shell's command binding.
        "agent_run_code" => Some(code_binding(
            &[
                ("language", p.text.as_deref().unwrap_or("")),
                ("code", p.command.as_deref().unwrap_or("")),
            ],
            p,
        )),
        // Path-family: write / edit / multi_edit / make_dir / delete /
        // open_in_editor / format_code all bind to a single path.
        "agent_write_file"
        | "agent_edit_file"
        | "agent_multi_edit"
        | "agent_make_dir"
        | "agent_open_path_in_editor"
        | "agent_format_code" => Some(write_binding("path", p)),
        // A token for moving to the Trash can't be spent on a real delete.
        "agent_delete_path" => {
            let mut pairs = vec![("path", p.path.as_deref().unwrap_or(""))];
            if p.to_trash == Some(true) {
                pairs.push(("to_trash", "1"));
            }
            Some(sha256_hex(&kv(&pairs)))
        }
        // Multi-file write: bound to the EXACT set of paths the user confirmed.
        // The `paths` value is the file paths joined by '\n', sorted — so a
        // token approved for one scaffold can't be reused for a different set
        // of files within the TTL, and caller-side ordering is irrelevant.
        // Reuses the existing `path` payload field to carry that joined string
        // (lowest-churn — no new ApprovalPayload field); the consume side in
        // `agent_write_files` rebuilds the same joined-sorted string.
        "agent_write_files" => Some(write_binding("paths", p)),
        // apply_patch binds to the EXACT unified-diff text the user confirmed,
        // carried in the `text` payload field. A swapped patch (even one
        // touching the same files) recomputes a different hash and is rejected.
        "agent_apply_patch" => Some(sha256_hex(&kv(&[(
            "patch",
            p.text.as_deref().unwrap_or(""),
        )]))),
        // Two-path family: move + copy.
        "agent_move_path" | "agent_copy_path" => Some(sha256_hex(&kv(&[
            ("from", p.from.as_deref().unwrap_or("")),
            ("to", p.to.as_deref().unwrap_or("")),
        ]))),
        // Undo restores the most-recent snapshot — the path isn't known
        // until pop time, so bind to a synthetic marker that at least ties
        // the token to "this minted-for-undo intent" (single-use binding
        // still prevents stale token replay of a different family).
        "agent_undo_last" => Some(sha256_hex(&kv(&[("op", "undo_last")]))),
        // Process family.
        "agent_kill_process" => {
            let signal = p.signal.as_deref().unwrap_or("TERM").to_ascii_uppercase();
            let pid_str = p.pid.unwrap_or(-1).to_string();
            let started = p.started.as_deref().unwrap_or("");
            Some(sha256_hex(&kv(&[
                ("pid", &pid_str),
                ("signal", &signal),
                ("started", started),
            ])))
        }
        // Clipboard write — bound to the exact text the user confirmed.
        "agent_clipboard_set" => Some(sha256_hex(&kv(&[(
            "text",
            p.text.as_deref().unwrap_or(""),
        )]))),
        // App-launch — bound to the bundle id / app name.
        "agent_open_app" => Some(sha256_hex(&kv(&[(
            "app",
            p.bundle_id.as_deref().unwrap_or(""),
        )]))),
        // Notification — bound to BOTH title + body as independent fields.
        // Old `text="${title}\x1f${body}"` was collision-prone (M-NEW-1).
        "agent_show_notification" => Some(sha256_hex(&kv(&[
            ("title", p.title.as_deref().unwrap_or("")),
            ("body", p.body.as_deref().unwrap_or("")),
        ]))),
        // AppleScript — sec re-review H-1: previously unbound. AppleScript
        // is strictly more powerful than agent_run_shell (it can issue
        // `do shell script` plus drive any scriptable app), so it
        // absolutely needs payload binding.
        "agent_applescript_run" => Some(code_binding(
            &[("script", p.script.as_deref().unwrap_or(""))],
            p,
        )),
        // git commit — bound to message + optional path so an approved commit
        // can't be replayed for a different one within the token TTL. Brings it
        // in line with every other mutating tool's approval model.
        "agent_git_commit" => Some(sha256_hex(&kv(&[
            ("message", p.text.as_deref().unwrap_or("")),
            ("path", p.path.as_deref().unwrap_or("")),
        ]))),
        // Screenshot: bind to a path target so a token issued for
        // "save to ~/Desktop/x.png" can't be reused for a different dest.
        "agent_screenshot" => Some(sha256_hex(&kv(&[(
            "path",
            p.path.as_deref().unwrap_or(""),
        )]))),
        // Computer Use — every desktop-input action binds to a single canonical
        // string carried in `text` (built identically on the TS mint side and
        // the Rust verify side). The tool name is already part of the token, so
        // sharing the `cu` key namespace across actions can't enable cross-tool
        // replay. cu_screenshot takes no args → a fixed marker.
        "agent_cu_screenshot" => Some(sha256_hex(&kv(&[("op", "cu_screenshot")]))),
        "agent_cu_move" | "agent_cu_click" | "agent_cu_drag" | "agent_cu_type" | "agent_cu_key"
        | "agent_cu_scroll" => Some(sha256_hex(&kv(&[("cu", p.text.as_deref().unwrap_or(""))]))),
        // Page loads — URL-bound.
        "agent_web_fetch" | "agent_browser_navigate" => {
            let mut pairs = vec![("url", p.url.as_deref().unwrap_or(""))];
            if p.local_app == Some(true) {
                pairs.push(("local_app", "1"));
            }
            Some(sha256_hex(&kv(&pairs)))
        }
        // Showing a finished file or a web app: bound to which one.
        "agent_open_result" => Some(sha256_hex(&kv(&[
            ("path", p.path.as_deref().unwrap_or("")),
            ("url", p.url.as_deref().unwrap_or("")),
        ]))),
        // Web search — bound to the exact query, which is what leaves the Mac.
        "agent_web_search" => Some(sha256_hex(&kv(&[(
            "query",
            p.text.as_deref().unwrap_or(""),
        )]))),
        // Clipboard read takes no arguments, so a fixed marker.
        "agent_clipboard_get" => Some(sha256_hex(&kv(&[("op", "clipboard_get")]))),
        // API requests — bound to everything that is sent. For call_api the
        // url field carries "<api>|<path>".
        "agent_http_request" | "agent_call_api" => {
            let map = |m: &Option<std::collections::HashMap<String, String>>| {
                let pairs: Vec<(&str, &str)> = m
                    .iter()
                    .flatten()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                kv(&pairs)
            };
            Some(sha256_hex(&kv(&[
                ("url", p.url.as_deref().unwrap_or("")),
                ("method", p.method.as_deref().unwrap_or("")),
                ("headers", &map(&p.headers)),
                ("query", &map(&p.query)),
                ("body", p.body.as_deref().unwrap_or("")),
            ])))
        }
        // Browser per-action — sec re-review H-NEW-2: after navigate the
        // CDP session was driven without further approval. Each
        // click/fill/screenshot/get_text/close is now bound to its target
        // selector + value where applicable so the user explicitly
        // approves each on-page action, not just the navigation.
        "agent_browser_click" => Some(sha256_hex(&kv(&[
            ("selector", p.text.as_deref().unwrap_or("")),
            ("page", p.url.as_deref().unwrap_or("")),
        ]))),
        "agent_browser_fill" => Some(sha256_hex(&kv(&[
            ("selector", p.text.as_deref().unwrap_or("")),
            ("value", p.body.as_deref().unwrap_or("")),
            ("page", p.url.as_deref().unwrap_or("")),
        ]))),
        "agent_browser_get_text" => Some(sha256_hex(&kv(&[(
            "selector",
            p.text.as_deref().unwrap_or(""),
        )]))),
        "agent_browser_screenshot" => Some(sha256_hex(&kv(&[("op", "screenshot")]))),
        "agent_browser_close" => Some(sha256_hex(&kv(&[("op", "close")]))),
        // MCP server spawn — bind to command + args + env keys. Values are
        // covered by the native confirmation (`mcp::LocalLaunch::identity`).
        "mcp_start_server" => {
            // argv is semantically ordered (do NOT sort).
            let args_joined = p
                .mcp_args
                .as_deref()
                .map(|a| a.join("\u{1f}"))
                .unwrap_or_default();
            // env_keys MUST be sorted on BOTH sides — consume side
            // (`mcp::launch_binding`) sorts before hashing, and serde-JSON
            // round-trips can shuffle key order. Without symmetric sort
            // here, legitimate MCP starts fail with "approval expired"
            // on roughly half of calls. (Infra audit H1, 2026-05-24.)
            let env_joined = p
                .mcp_env_keys
                .as_deref()
                .map(|k| {
                    let mut sorted: Vec<String> = k.to_vec();
                    sorted.sort();
                    sorted.join("\u{1f}")
                })
                .unwrap_or_default();
            Some(sha256_hex(&kv(&[
                ("cmd", p.mcp_command.as_deref().unwrap_or("")),
                ("args", &args_joined),
                ("env_keys", &env_joined),
            ])))
        }
        // MCP tool call — bound to (server, tool). Args are NOT in the
        // binding: number-format drift between JS `JSON.stringify` and Rust
        // `serde_json::Number::to_string` (e.g. `1.0` vs `1`) makes a
        // canonical-JSON binding silently break in the float case. The
        // user-confirmation modal already shows the exact args at call time;
        // the IPC gate ensures a leaked token for benign tool X cannot be
        // replayed against dangerous tool Y on the same server within the
        // 60s TTL. (Audit C2, 2026-05-26.)
        "mcp_call_tool" => Some(sha256_hex(&kv(&[
            ("server", p.mcp_server.as_deref().unwrap_or("")),
            ("tool", p.mcp_tool.as_deref().unwrap_or("")),
        ]))),
        // Runtime-state-mutating tools that ARE in the frontend DANGEROUS_TOOLS
        // set but previously had no Rust-side binding (audit A08/A25/A38) — a
        // gate that only the renderer enforced. watch_path spawns a persistent
        // OS watcher (bind to the watched path); stop_watch/task_cancel destroy
        // other runtime state by id (bind to that id, carried in `text`).
        "agent_watch_path" => Some(sha256_hex(&kv(&[(
            "path",
            p.path.as_deref().unwrap_or(""),
        )]))),
        "agent_stop_watch" => Some(sha256_hex(&kv(&[(
            "watch_id",
            p.text.as_deref().unwrap_or(""),
        )]))),
        "task_cancel" => Some(sha256_hex(&kv(&[(
            "task_id",
            p.text.as_deref().unwrap_or(""),
        )]))),
        _ => None,
    }
}

/// Binding for a tool that runs code: its fields, plus the choice to run
/// without the shell sandbox when that was approved, so a token for a caged
/// run can't start an uncaged one.
fn code_binding(fields: &[(&str, &str)], p: &ApprovalPayload) -> String {
    let mut pairs = fields.to_vec();
    if p.unsandboxed == Some(true) {
        pairs.push(("unsandboxed", "1"));
    }
    if p.asked == Some(true) {
        pairs.push(("asked", "1"));
    }
    if p.use_ollama == Some(true) {
        pairs.push(("use_ollama", "1"));
    }
    if p.full_access == Some(true) {
        pairs.push(("full_access", "1"));
    }
    if p.read_only == Some(true) {
        pairs.push(("read_only", "1"));
    }
    sha256_hex(&kv(&pairs))
}

/// Binding for a file write: its path or paths under `key`, plus, when the
/// approval covers a new `.env` file, that choice and every file's content.
fn write_binding(key: &str, p: &ApprovalPayload) -> String {
    let mut pairs = vec![(key, p.path.as_deref().unwrap_or(""))];
    let contents: Vec<(String, &str)> = p
        .contents
        .iter()
        .flatten()
        .enumerate()
        .map(|(i, c)| (format!("content{i:04}"), c.as_str()))
        .collect();
    if p.new_env == Some(true) {
        pairs.push(("new_env", "1"));
        pairs.extend(contents.iter().map(|(k, c)| (k.as_str(), *c)));
    }
    sha256_hex(&kv(&pairs))
}

/// Length-prefixed canonical encoding of key/value pairs. Returns a string
/// like `7:command=ls -la\x1f` — the leading `&lt;len&gt;:` makes the boundary
/// unambiguous regardless of what the value contains.
///
/// Code re-review L-NEW-5: pairs are sorted by key before encoding so the
/// canonical form is independent of caller-side argument order. A future
/// contributor reordering arms in `binding_for` would otherwise silently
/// break mint/verify symmetry with no compile-time signal.
fn kv(pairs: &[(&str, &str)]) -> String {
    let mut sorted: Vec<&(&str, &str)> = pairs.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = String::with_capacity(64 + sorted.iter().map(|(_, v)| v.len()).sum::<usize>());
    for (k, v) in sorted {
        use std::fmt::Write;
        let _ = write!(out, "{}:{}={}\u{1f}", v.len(), k, v);
    }
    out
}

/// SHA-256 hex of an arbitrary string. Used everywhere a binding is needed.
pub(crate) fn sha256_hex(s: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let out = h.finalize();
    let mut hex = String::with_capacity(64);
    for b in out {
        use std::fmt::Write;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

/* ── Agent tool commands ── */

#[tauri::command]
pub async fn agent_read_file(
    path: String,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<agent::ReadResult, String> {
    agent::read_file(path, offset, limit).await
}

#[tauri::command]
pub async fn agent_list_dir(path: String) -> Result<agent::DirListing, String> {
    agent::list_dir(path).await
}

/// Shared helper — rebuilds the binding for a tool family from its actual
/// IPC arguments and verifies the approval token. `recompute_binding` is
/// the source of truth on the consume side; the matching mint side lives
/// in `binding_for`. Both MUST produce the same canonical string for the
/// same logical payload — drift = silent reject of every legitimate call.
pub(crate) fn verify_bound(
    tool: &str,
    approval: &str,
    payload: ApprovalPayload,
) -> Result<(), String> {
    let Some(expected) = binding_for(tool, &payload) else {
        return Err(format!(
            "internal: tool {tool} has no binding declared but expected one"
        ));
    };
    if !approval::consume_with_binding(tool, approval, &expected) {
        return Err("tool approval required or expired".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_run_shell(
    command: String,
    opts: Option<agent::ShellOpts>,
    op_id: Option<String>,
    approval: String,
) -> Result<agent::ShellResult, String> {
    // Approval is bound to a SHA-256 hash of the exact command string: a
    // token approved for `ls` cannot be reused for `rm -rf` even within the
    // 60s TTL. The fingerprint is recomputed here from the command we are
    // about to run, so the frontend can't approve one string and execute
    // another.
    verify_bound(
        "agent_run_shell",
        &approval,
        ApprovalPayload {
            command: Some(command.clone()),
            unsandboxed: opts.as_ref().and_then(|o| o.allow_unsandboxed),
            asked: opts.as_ref().and_then(|o| o.asked),
            use_ollama: opts.as_ref().and_then(|o| o.use_ollama),
            full_access: opts.as_ref().and_then(|o| o.full_access),
            read_only: opts.as_ref().and_then(|o| o.read_only),
            ..Default::default()
        },
    )?;
    agent::run_shell(command, opts, op_id).await
}

#[tauri::command]
pub fn agent_cancel_shell(op_id: String) {
    agent::cancel_shell(op_id);
}

/// Whether the shell sandbox is in force, and why not when it is off.
#[tauri::command(async)]
pub fn agent_sandbox_status() -> agent::shell::SandboxStatus {
    agent::shell::sandbox_status()
}

/// The folders the person added that commands may write to.
#[tauri::command]
pub fn agent_write_folders_list() -> Vec<agent::cage_writes::WriteFolder> {
    agent::cage_writes::write_folders()
}

/// Ask the person to pick a folder commands may write to, in the native
/// folder picker (the only way one is added), and add it. Unchanged when
/// they cancel.
#[tauri::command]
pub async fn agent_write_folders_add(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<Vec<agent::cage_writes::WriteFolder>, String> {
    use tauri_plugin_dialog::DialogExt;
    if webview.label() != "main" {
        return Err(
            "Folders commands may write to are added from the main Froglips window.".into(),
        );
    }
    // Desktop input the agent asks for is refused while the picker is open.
    let picked = crate::mcp::confirm::while_shown(async move {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_title("Choose a folder commands may write to")
            .pick_folder(move |picked| {
                let _ = tx.send(picked);
            });
        rx.await.ok().flatten()
    })
    .await;
    let Some(picked) = picked else {
        return Ok(agent::cage_writes::write_folders());
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("the chosen folder can't be used: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || agent::cage_writes::add_write_folder(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// Stop letting commands write to `path`.
#[tauri::command]
pub fn agent_write_folders_remove(
    path: String,
    webview: tauri::Webview,
) -> Result<Vec<agent::cage_writes::WriteFolder>, String> {
    if webview.label() != "main" {
        return Err(
            "Folders commands may write to are changed from the main Froglips window.".into(),
        );
    }
    agent::cage_writes::remove_write_folder(&path)
}

#[tauri::command]
pub async fn agent_run_code(
    language: String,
    code: String,
    opts: Option<agent::ShellOpts>,
    op_id: Option<String>,
    approval: String,
) -> Result<agent::ShellResult, String> {
    let opts = opts.unwrap_or_default();
    // Bound to the exact language + code so a token approved for one snippet
    // can't be reused to run a different one within the TTL. Same containment
    // posture as agent_run_shell (this is arbitrary code execution).
    verify_bound(
        "agent_run_code",
        &approval,
        ApprovalPayload {
            command: Some(code.clone()),
            text: Some(language.clone()),
            unsandboxed: opts.allow_unsandboxed,
            use_ollama: opts.use_ollama,
            asked: opts.asked,
            full_access: opts.full_access,
            ..Default::default()
        },
    )?;
    agent::run_code(
        language,
        code,
        opts.timeout_secs,
        op_id,
        opts.allow_unsandboxed == Some(true),
        opts.use_ollama == Some(true),
        agent::Reach::of(opts.asked == Some(true), opts.full_access == Some(true)),
    )
    .await
}

#[tauri::command]
pub async fn agent_write_file(
    path: String,
    content: String,
    approval: String,
    new_env: Option<bool>,
) -> Result<String, String> {
    // Path-bound: a token approved for `notes.md` cannot be silently reused
    // to clobber `~/.bashrc` within the 60s TTL. A new `.env` file is bound to
    // its content too.
    let new_env = new_env == Some(true);
    verify_bound(
        "agent_write_file",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            new_env: Some(new_env),
            contents: new_env.then(|| vec![content.clone()]),
            ..Default::default()
        },
    )?;
    if new_env {
        return agent::write_new_env_file(path, content).await;
    }
    agent::write_file(path, content).await
}

/// Canonical join of a multi-write request's paths: sorted, '\n'-separated.
/// This is the EXACT string both sides of the binding agree on — the frontend
/// mints `mint_tool_approval("agent_write_files", payload.path = join_paths(...))`
/// and this command rebuilds it from the actual `files` argument. Sorting makes
/// the binding independent of the order the model emitted the files in.
fn join_write_files_paths(files: &[agent::WriteFileSpec]) -> String {
    let mut paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    paths.sort_unstable();
    paths.join("\n")
}

#[tauri::command]
pub async fn agent_write_files(
    files: Vec<agent::WriteFileSpec>,
    approval: String,
    new_env: Option<bool>,
) -> Result<serde_json::Value, String> {
    // Bound to the EXACT set of paths (sorted, '\n'-joined): a token approved
    // for one scaffold cannot be silently reused to write a different set of
    // files within the 60s TTL. Fail closed — recomputed here from the files
    // we are about to write so the frontend can't approve one set and write
    // another. DANGEROUS: this creates many files in one approval.
    let new_env = new_env == Some(true);
    verify_bound(
        "agent_write_files",
        &approval,
        ApprovalPayload {
            path: Some(join_write_files_paths(&files)),
            new_env: Some(new_env),
            contents: new_env.then(|| {
                files
                    .iter()
                    .map(|f| format!("{}\n{}", f.path, f.content))
                    .collect()
            }),
            ..Default::default()
        },
    )?;
    agent::write_files(files, new_env).await
}

#[tauri::command]
pub async fn agent_edit_file(
    path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
    approval: String,
) -> Result<agent::EditResult, String> {
    // edit_file mutates the filesystem just like write_file — require the
    // same path-bound approval token so a refactor or new caller cannot
    // accidentally bypass the user confirmation gate AND so a token issued
    // for one file can't quietly be spent on another.
    verify_bound(
        "agent_edit_file",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::edit_file(path, old_string, new_string, replace_all).await
}

#[tauri::command]
pub async fn agent_file_exists(path: String) -> Result<agent::ExistsResult, String> {
    agent::file_exists(path).await
}

/// Read-only multi-file read (exp #2). No approval — same gate as
/// `agent_read_file`, applied per file.
#[tauri::command]
pub async fn agent_read_files(paths: Vec<String>) -> Result<serde_json::Value, String> {
    agent::read_files(paths).await
}

#[tauri::command]
pub async fn agent_search_files(
    path: String,
    pattern: String,
    glob: Option<String>,
    regex: Option<bool>,
    context: Option<u32>,
) -> Result<agent::SearchResult, String> {
    agent::search_files(path, pattern, glob, regex, context).await
}

/// Apply a multi-file unified diff atomically (exp #3). Bound to the exact
/// patch text the user confirmed so a swapped diff can't ride the same token.
#[tauri::command]
pub async fn agent_apply_patch(
    patch: String,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_apply_patch",
        &approval,
        ApprovalPayload {
            text: Some(patch.clone()),
            ..Default::default()
        },
    )?;
    agent::apply_patch(patch).await
}

#[tauri::command]
pub async fn agent_multi_edit(
    path: String,
    edits: Vec<agent::EditOp>,
    approval: String,
) -> Result<agent::MultiEditResult, String> {
    // multi_edit is a batched form of edit_file; same path-bound approval.
    verify_bound(
        "agent_multi_edit",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::multi_edit(path, edits).await
}

#[tauri::command]
pub async fn agent_git_status(path: Option<String>) -> Result<agent::GitResult, String> {
    agent::git_status(path).await
}

#[tauri::command]
pub async fn agent_git_diff(
    path: Option<String>,
    staged: Option<bool>,
) -> Result<agent::GitResult, String> {
    agent::git_diff(path, staged).await
}

#[tauri::command]
pub async fn agent_git_log(
    path: Option<String>,
    limit: Option<u32>,
) -> Result<agent::GitResult, String> {
    agent::git_log(path, limit).await
}

#[tauri::command]
pub async fn agent_git_show(
    reference: String,
    path: Option<String>,
) -> Result<agent::GitResult, String> {
    agent::git_show(reference, path).await
}

#[tauri::command]
pub async fn agent_git_branches(path: Option<String>) -> Result<agent::GitResult, String> {
    agent::git_branches(path).await
}

#[tauri::command]
pub async fn agent_git_commit(
    message: String,
    path: Option<String>,
    approval: String,
) -> Result<agent::GitResult, String> {
    verify_bound(
        "agent_git_commit",
        &approval,
        ApprovalPayload {
            text: Some(message.clone()),
            path: path.clone(),
            ..Default::default()
        },
    )?;
    agent::git_commit(message, path).await
}

#[tauri::command]
pub async fn agent_web_fetch(
    url: String,
    approval: String,
    stay_on_host: Option<bool>,
    local_app: Option<bool>,
) -> Result<agent::WebFetchResult, String> {
    verify_bound(
        "agent_web_fetch",
        &approval,
        ApprovalPayload {
            url: Some(url.clone()),
            local_app,
            ..Default::default()
        },
    )?;
    if local_app == Some(true) {
        return agent::fetch_local_app(url).await;
    }
    agent::web_fetch(url, stay_on_host.unwrap_or(false)).await
}

#[tauri::command]
pub async fn agent_web_search(
    query: String,
    n: Option<usize>,
    approval: String,
) -> Result<agent::WebSearchResult, String> {
    verify_bound(
        "agent_web_search",
        &approval,
        ApprovalPayload {
            text: Some(query.clone()),
            ..Default::default()
        },
    )?;
    agent::web_search(query, n).await
}

#[tauri::command]
pub async fn agent_read_pdf(path: String, limit: Option<u64>) -> Result<agent::PdfResult, String> {
    agent::read_pdf(path, limit).await
}

#[tauri::command]
pub async fn agent_screenshot(
    out_path: Option<String>,
    approval: String,
) -> Result<agent::ScreenshotResult, String> {
    // Approval gate (sec review H4): a screenshot can expose any window the
    // user has open — bank, password manager, IDE, Slack — and with a path
    // the captured bytes are then readable via `agent_read_file` (without
    // one they are kept where the agent cannot read). Always require explicit
    // confirmation, bound to the output path so a token for `~/x.png` can't
    // silently be reused for `~/Documents/secrets.png`.
    verify_bound(
        "agent_screenshot",
        &approval,
        ApprovalPayload {
            path: out_path.clone(),
            ..Default::default()
        },
    )?;
    agent::screenshot(out_path).await
}

/* ── Computer Use (gated macOS desktop control) ─────────────────────────────
 *
 * Each cu_* command is bound by `verify_bound` to a canonical string the TS
 * side reproduces verbatim when it mints the token (tauri-api.ts). The bodies
 * cfg-branch: real work on macOS (agent::computer), a clear error elsewhere.
 * Accessibility-permission enforcement lives inside agent::computer (fail
 * closed) so a non-granted call returns guidance instead of a silent no-op. */

/// Read-only: is Froglips trusted for Accessibility? `prompt=true` triggers the
/// macOS "open Accessibility settings" dialog when it is not. No approval — it
/// neither reads screen content nor posts input.
#[tauri::command]
pub fn agent_cu_check_permission(prompt: bool) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(agent::computer::check_permission(prompt))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = prompt;
        Ok(false)
    }
}

/// Run a desktop action, which may first wait for another app to come to the
/// front, off the async threads.
#[cfg(target_os = "macos")]
async fn cu_act(
    act: impl FnOnce() -> serde_json::Value + Send + 'static,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(act)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn agent_cu_screenshot(approval: String) -> Result<serde_json::Value, String> {
    verify_bound("agent_cu_screenshot", &approval, ApprovalPayload::default())?;
    #[cfg(target_os = "macos")]
    {
        agent::computer::screenshot().await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

#[tauri::command]
pub async fn agent_cu_move(x: i64, y: i64, approval: String) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_move",
        &approval,
        ApprovalPayload {
            text: Some(format!("{x}|{y}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::move_to(x as f64, y as f64)).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

#[tauri::command]
pub async fn agent_cu_click(
    x: i64,
    y: i64,
    button: String,
    count: u32,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_click",
        &approval,
        ApprovalPayload {
            text: Some(format!("{x}|{y}|{button}|{count}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::click(x as f64, y as f64, &button, count)).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&button, count);
        Err("computer use is macOS-only".into())
    }
}

#[tauri::command]
pub async fn agent_cu_drag(
    x1: i64,
    y1: i64,
    x2: i64,
    y2: i64,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_drag",
        &approval,
        ApprovalPayload {
            text: Some(format!("{x1}|{y1}|{x2}|{y2}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::drag(x1 as f64, y1 as f64, x2 as f64, y2 as f64)).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

#[tauri::command]
pub async fn agent_cu_scroll(
    x: i64,
    y: i64,
    dx: i64,
    dy: i64,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_scroll",
        &approval,
        ApprovalPayload {
            text: Some(format!("{x}|{y}|{dx}|{dy}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::scroll(x as f64, y as f64, dx as i32, dy as i32)).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

/// Brings app `pid` to the front on the main thread, where AppKit expects it.
#[cfg(target_os = "macos")]
fn bring_front(app: &tauri::AppHandle) -> impl FnOnce(i32) + '_ {
    move |pid| {
        let _ = app.run_on_main_thread(move || agent::computer::activate(pid));
    }
}

/// Types `text` into app `target`, the app the approval named; the binding
/// covers both.
#[tauri::command]
pub async fn agent_cu_type(
    app: tauri::AppHandle,
    text: String,
    target: i32,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_type",
        &approval,
        ApprovalPayload {
            text: Some(format!("{target}|{text}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::type_text(&text, target, bring_front(&app))).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, target);
        Err("computer use is macOS-only".into())
    }
}

/// Presses `keys` in app `target`, the app the approval named; the binding
/// covers both.
#[tauri::command]
pub async fn agent_cu_key(
    app: tauri::AppHandle,
    keys: String,
    target: i32,
    approval: String,
) -> Result<serde_json::Value, String> {
    verify_bound(
        "agent_cu_key",
        &approval,
        ApprovalPayload {
            text: Some(format!("{target}|{keys}")),
            ..Default::default()
        },
    )?;
    #[cfg(target_os = "macos")]
    {
        cu_act(move || agent::computer::key(&keys, target, bring_front(&app))).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, target);
        Err("computer use is macOS-only".into())
    }
}

/// Read-only: the app typing and keys would go to (the one whose window is in
/// front of all others apart from Froglips'), for the approval to name.
#[tauri::command]
pub async fn agent_cu_input_target() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app = tokio::task::spawn_blocking(agent::computer::input_target)
            .await
            .map_err(|e| format!("input target task failed: {e}"))??;
        serde_json::to_value(app).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

/// Read-only: which app a click at each screenshot point reaches, for the
/// approval to name; refused like the action when input may not be posted, a
/// point is on a Froglips window or element, or on the menu bar's app menus.
/// With `drag`, the two points are a drag's ends and its whole path is checked.
#[tauri::command]
pub async fn agent_cu_point_owners(
    points: Vec<(i64, i64)>,
    drag: Option<bool>,
) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let pts: Vec<(f64, f64)> = points.iter().map(|&(x, y)| (x as f64, y as f64)).collect();
        let drag = drag == Some(true);
        tokio::task::spawn_blocking(move || agent::computer::point_owners(&pts, drag))
            .await
            .map_err(|e| format!("point lookup task failed: {e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (points, drag);
        Err("computer use is macOS-only".into())
    }
}

/// Read-only: current cursor location. No approval (observes, never acts).
#[tauri::command]
pub async fn agent_cu_cursor_position() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(agent::computer::cursor_position())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("computer use is macOS-only".into())
    }
}

#[tauri::command]
pub async fn agent_clipboard_get(approval: String) -> Result<String, String> {
    // The clipboard often holds something private, so reading it is confirmed
    // like a screenshot.
    verify_bound("agent_clipboard_get", &approval, ApprovalPayload::default())?;
    agent::clipboard_get().await
}

#[tauri::command]
pub async fn agent_clipboard_set(text: String, approval: String) -> Result<(), String> {
    // Approval gate (sec review S-C2): clipboard hijack attack — a prompt-
    // injected model can silently overwrite the user's clipboard right
    // before they paste (bank account, password, address). Bind to the
    // exact text the user confirmed so a token for "hello" can't be reused
    // to set arbitrary text within the 60s TTL.
    verify_bound(
        "agent_clipboard_set",
        &approval,
        ApprovalPayload {
            text: Some(text.clone()),
            ..Default::default()
        },
    )?;
    agent::clipboard_set(text).await
}

/// Which app bundle `agent_open_app` would start for `name`, and who signed
/// it, for the approval window. Starts nothing.
#[tauri::command]
pub async fn agent_resolve_app(name: String) -> Result<agent::AppTarget, String> {
    agent::resolve_app(name).await
}

#[tauri::command]
pub async fn agent_open_app(name: String, approval: String) -> Result<String, String> {
    // Approval gate (sec review S-C2): launching an arbitrary app is a real
    // capability — e.g. opening 1Password or System Settings under the
    // user's session. Bind to the app identifier so a token for `Calculator`
    // doesn't silently launch `Terminal`.
    verify_bound(
        "agent_open_app",
        &approval,
        ApprovalPayload {
            bundle_id: Some(name.clone()),
            ..Default::default()
        },
    )?;
    agent::open_app(name).await
}

/// Show the user a finished file, or a web app running on this Mac, in their
/// own apps.
#[tauri::command]
pub async fn agent_open_result(
    path: Option<String>,
    url: Option<String>,
    approval: String,
) -> Result<agent::Opened, String> {
    verify_bound(
        "agent_open_result",
        &approval,
        ApprovalPayload {
            path: path.clone(),
            url: url.clone(),
            ..Default::default()
        },
    )?;
    agent::open_result(path, url).await
}

#[tauri::command]
pub async fn agent_show_notification(
    title: String,
    body: String,
    approval: String,
) -> Result<(), String> {
    // Approval gate (sec review S-C2): notifications can phish — popping
    // "macOS Update Available — click here" is a real attack surface. Bind
    // to title + body as INDEPENDENT fields (sec re-review M-NEW-1 caught
    // the prior `"${title}\x1f${body}"` collision).
    verify_bound(
        "agent_show_notification",
        &approval,
        ApprovalPayload {
            title: Some(title.clone()),
            body: Some(body.clone()),
            ..Default::default()
        },
    )?;
    agent::show_notification(title, body).await
}

/// Resolve a citation to the file it would open. Opens nothing; the chat view
/// shows the result to the user before calling `agent_open_path_in_editor`.
#[tauri::command]
pub async fn agent_resolve_open_target(path: String) -> Result<agent::OpenTarget, String> {
    agent::resolve_open_target(&path)
}

#[tauri::command]
pub async fn agent_open_path_in_editor(
    path: String,
    line: Option<u32>,
    approval: String,
) -> Result<String, String> {
    // Approval gate (sec review S-C2): opening a path in an external editor
    // (`code`, `cursor`, `open`) is a side-effect the user should see. Bind
    // to the path so a token for one file isn't silently reused.
    verify_bound(
        "agent_open_path_in_editor",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::open_path_in_editor(path, line).await
}

#[tauri::command]
pub async fn agent_applescript_run(
    script: String,
    approval: String,
    allow_unsandboxed: Option<bool>,
    asked: Option<bool>,
    full_access: Option<bool>,
) -> Result<agent::ShellResult, String> {
    // Bound to the script: it can do all a shell command can, and drive any
    // scriptable app.
    verify_bound(
        "agent_applescript_run",
        &approval,
        ApprovalPayload {
            script: Some(script.clone()),
            unsandboxed: allow_unsandboxed,
            asked,
            full_access,
            ..Default::default()
        },
    )?;
    let reach = agent::Reach::of(asked == Some(true), full_access == Some(true));
    agent::applescript_run(script, allow_unsandboxed == Some(true), reach).await
}

#[tauri::command]
pub async fn agent_http_request(
    input: agent::HttpReqInput,
    approval: String,
) -> Result<agent::HttpResp, String> {
    // Bound to the whole request, so an approval can't be reused for another
    // address, method, header or body within the 60s TTL.
    verify_bound(
        "agent_http_request",
        &approval,
        ApprovalPayload {
            url: Some(input.url.clone()),
            method: Some(input.method.clone()),
            headers: input.headers.clone(),
            body: input.body.clone(),
            ..Default::default()
        },
    )?;
    agent::http_request(input).await
}

#[tauri::command]
pub async fn agent_call_api(
    input: agent::CallApiInput,
    approval: String,
) -> Result<agent::HttpResp, String> {
    // Bound to the whole request: the stored key is attached to it, so nothing
    // may differ from what was approved.
    verify_bound(
        "agent_call_api",
        &approval,
        ApprovalPayload {
            url: Some(format!("{}|{}", input.api, input.path)),
            method: Some(input.method.clone()),
            headers: input.headers.clone(),
            query: input.query.clone(),
            body: input.body.clone(),
            ..Default::default()
        },
    )?;
    agent::call_api(input).await
}

#[tauri::command]
pub async fn agent_find_definition(
    symbol: String,
    path: Option<String>,
) -> Result<agent::SearchResult, String> {
    agent::find_definition(symbol, path).await
}

#[tauri::command]
pub async fn agent_find_references(
    symbol: String,
    path: Option<String>,
) -> Result<agent::SearchResult, String> {
    agent::find_references(symbol, path).await
}

#[tauri::command]
pub async fn agent_format_code(
    path: String,
    approval: String,
) -> Result<agent::FormatResult, String> {
    // Path-bound approval gate (sec review L6 + S-C2 family): format_code
    // mutates the target file in place by shelling out to the platform
    // formatter (`prettier`, `rustfmt`, etc.). Without a gate it bypasses
    // every other approval the user has on file edits.
    verify_bound(
        "agent_format_code",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::format_code(path).await
}

/* ── Browser automation ──────────────────────────────────────────────────── */

#[tauri::command]
pub async fn agent_browser_navigate(
    url: String,
    approval: String,
    stay_on_host: Option<bool>,
    local_app: Option<bool>,
) -> Result<agent::BrowserNavigateResult, String> {
    // Approval gate + URL-bound (sec review H3). The web_fetch path enforces
    // a private-range / link-local / metadata-IP denylist; the headless
    // browser tool previously bypassed that entirely (it has its own DNS
    // resolution, cookies, JS execution, and supports `file://`, `chrome://`,
    // etc.). We do BOTH here:
    //   1. Run the SSRF guard for HTTP(S) URLs and reject any non-HTTP(S)
    //      scheme outright (file://, chrome://, javascript:, data: are dead).
    //   2. Bind the approval token to the exact URL so a token for a public
    //      docs page can't be silently reused on `http://localhost:11434`.
    // A web app on this Mac opens only with `local_app`, which is part of what
    // the approval is bound to, and only at an address `local_app_port` takes.
    let local_app = local_app == Some(true);
    let parsed = url::Url::parse(&url).map_err(|e| format!("invalid url: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("scheme {other} not permitted for browser_navigate")),
    }
    if let Some(host) = parsed.host_str() {
        // Reuse the same SSRF host check the web tools use.
        if !local_app && !agent::web::is_safe_public_host(host) {
            return Err(format!("host {host} is not permitted for browser_navigate"));
        }
    } else {
        return Err("url has no host".into());
    }
    verify_bound(
        "agent_browser_navigate",
        &approval,
        ApprovalPayload {
            url: Some(url.clone()),
            local_app: Some(local_app),
            ..Default::default()
        },
    )?;
    if local_app {
        return agent::browser::navigate_local_app(url).await;
    }
    agent::browser::navigate(url, stay_on_host.unwrap_or(false)).await
}

// Sec re-review H-NEW-2: previously only browser_navigate was approval-
// gated. After the user approved a navigation to e.g. github.com the
// model could drive click/fill/get_text/screenshot/close without further
// consent — fill the password field, click "Authorize", or screenshot the
// logged-in account. Each interactive action is now bound to its target
// selector + value where applicable so the user explicitly approves
// each on-page action. A click and typed text also name the page they are
// for, and nothing happens when the tab has moved to another site since.

/// The address of the page open in the browser tool; None when none is.
#[tauri::command]
pub async fn agent_browser_page() -> Option<String> {
    agent::browser::open_page().await
}

#[tauri::command]
pub async fn agent_browser_click(
    selector: String,
    page: String,
    approval: String,
    stay_on_host: Option<bool>,
) -> Result<agent::BrowserOkResult, String> {
    verify_bound(
        "agent_browser_click",
        &approval,
        ApprovalPayload {
            text: Some(selector.clone()),
            url: Some(page.clone()),
            ..Default::default()
        },
    )?;
    agent::browser::click(selector, page, stay_on_host.unwrap_or(false)).await
}

#[tauri::command]
pub async fn agent_browser_fill(
    selector: String,
    value: String,
    page: String,
    approval: String,
    stay_on_host: Option<bool>,
) -> Result<agent::BrowserOkResult, String> {
    verify_bound(
        "agent_browser_fill",
        &approval,
        ApprovalPayload {
            text: Some(selector.clone()),
            body: Some(value.clone()),
            url: Some(page.clone()),
            ..Default::default()
        },
    )?;
    agent::browser::fill(selector, value, page, stay_on_host.unwrap_or(false)).await
}

#[tauri::command]
pub async fn agent_browser_screenshot(
    approval: String,
) -> Result<agent::BrowserScreenshotResult, String> {
    verify_bound(
        "agent_browser_screenshot",
        &approval,
        ApprovalPayload::default(),
    )?;
    agent::browser::screenshot().await
}

#[tauri::command]
pub async fn agent_browser_get_text(
    selector: Option<String>,
    approval: String,
) -> Result<agent::BrowserTextResult, String> {
    verify_bound(
        "agent_browser_get_text",
        &approval,
        ApprovalPayload {
            text: selector.clone(),
            ..Default::default()
        },
    )?;
    agent::browser::get_text(selector).await
}

#[tauri::command]
pub async fn agent_browser_close(approval: String) -> Result<agent::BrowserOkResult, String> {
    verify_bound("agent_browser_close", &approval, ApprovalPayload::default())?;
    agent::browser::close().await
}

/* ── Filesystem watcher ─────────────────────────────────────────────────── */

#[tauri::command]
pub async fn agent_watch_path(
    path: String,
    glob: Option<String>,
    debounce_ms: Option<u64>,
    approval: String,
) -> Result<agent::fs_watcher::WatchHandle, String> {
    // Path-bound: watch_path spawns a persistent OS filesystem watcher; gate it
    // with a token like every other DANGEROUS tool so the renderer can't start
    // one without the confirmation modal (audit A08).
    verify_bound(
        "agent_watch_path",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::fs_watcher::watch_path(path, glob, debounce_ms).await
}

#[tauri::command]
pub fn agent_list_watches() -> Vec<agent::fs_watcher::WatchInfo> {
    agent::fs_watcher::list_watches()
}

#[tauri::command]
pub async fn agent_poll_watch(
    id: String,
    since_ms: Option<u64>,
    max_events: Option<u32>,
) -> Result<agent::fs_watcher::WatchPoll, String> {
    agent::fs_watcher::poll_watch(id, since_ms, max_events).await
}

#[tauri::command]
pub fn agent_stop_watch(id: String, approval: String) -> Result<(), String> {
    // Destroys runtime state (a watcher the user set up) by id — bound to that
    // id so the gate isn't renderer-only (audit A25).
    verify_bound(
        "agent_stop_watch",
        &approval,
        ApprovalPayload {
            text: Some(id.clone()),
            ..Default::default()
        },
    )?;
    agent::fs_watcher::stop_watch(id)
}

/* ── Task queue ──────────────────────────────────────────────────────────── */

#[tauri::command(async)]
pub fn task_create(
    command: String,
    cwd: Option<String>,
    asked: Option<bool>,
    approval: String,
    use_ollama: Option<bool>,
    full_access: Option<bool>,
) -> Result<task_queue::TaskInfo, String> {
    // task_create runs the command through `sh -c` exactly like agent_run_shell, so it MUST share the same command-bound
    // approval gate. Without it a prompt-injected model could background-spawn
    // arbitrary shell, bypassing the shell-approval mechanism entirely.
    // Bound to the SHA-256 of the exact command string (same shape as
    // agent_run_shell) so an approval for one command can't run another.
    verify_bound(
        "task_create",
        &approval,
        ApprovalPayload {
            command: Some(command.clone()),
            asked,
            use_ollama,
            full_access,
            ..Default::default()
        },
    )?;
    task_queue::create(
        command,
        cwd,
        asked == Some(true),
        use_ollama == Some(true),
        full_access == Some(true),
    )
}

#[tauri::command]
pub fn task_status(id: String) -> Result<task_queue::TaskInfo, String> {
    task_queue::status(&id).ok_or_else(|| format!("no task {id}"))
}

#[tauri::command]
pub fn task_list() -> Vec<task_queue::TaskInfo> {
    task_queue::list()
}

#[tauri::command]
pub fn task_cancel(id: String, approval: String) -> Result<(), String> {
    // Destroys other runtime state (kills an in-flight background task) by id —
    // bound to that id; sibling task_create is already bound (audit A38).
    verify_bound(
        "task_cancel",
        &approval,
        ApprovalPayload {
            text: Some(id.clone()),
            ..Default::default()
        },
    )?;
    task_queue::cancel(&id)
}

// task_prune IPC removed 2026-05-26 SE review round 2 — no FE consumer.
// The opportunistic prune that actually runs lives at
// task_queue::create (AUTO_PRUNE_AFTER_SECS = 30 min). Re-add only if a
// user-facing "Clear finished tasks" button materializes.

/* ── ask_user ────────────────────────────────────────────────────────────── */

/// Wait for the user's answer to a question the calling window shows. The id
/// is chosen by that window, so no event is broadcast to other windows.
#[tauri::command]
pub async fn agent_ask_user(
    id: String,
    question: String,
    hint: Option<String>,
) -> Result<String, String> {
    let rx = ask_user::prepare(&id, &question, hint.as_deref())?;
    ask_user::await_reply(rx, &id).await
}

#[tauri::command]
pub fn agent_ask_user_reply(id: String, answer: String) -> Result<(), String> {
    ask_user::reply(&id, answer)
}

#[tauri::command]
pub fn agent_ask_user_cancel(id: String) {
    ask_user::cancel(&id);
}

/* ── Risk classification + policy ────────────────────────────────────────── */

#[tauri::command]
pub fn agent_classify_shell(command: String) -> String {
    agent::classify_shell_risk(&command).to_string()
}

#[tauri::command]
pub fn agent_classify_applescript(script: String) -> String {
    agent::classify_applescript_risk(&script).to_string()
}

/// Why a call asks although the user has Full access on: "delete", "message",
/// "money" or "screen"; None when it runs without asking.
#[tauri::command]
pub async fn agent_full_access_stop(
    kind: String,
    text: String,
    language: Option<String>,
) -> Result<Option<&'static str>, String> {
    use agent::full_access as fa;
    match kind.as_str() {
        "command" => Ok(fa::command_stop(&text)),
        "code" => Ok(fa::code_stop(language.as_deref().unwrap_or(""), &text)),
        "applescript" => Ok(fa::applescript_stop(&text)),
        "browser-click" => agent::browser::click_stop(text).await,
        _ => Err(format!("unknown kind: {kind}")),
    }
}

/// The program an agent's command started that has a window over an approval
/// request in this window, or None. `left`, `top`, `width` and `height` are
/// the request's place as parts (0 to 1) of the page.
#[tauri::command]
pub async fn agent_request_cover(
    window: tauri::WebviewWindow,
    left: f64,
    top: f64,
    width: f64,
    height: f64,
) -> Option<agent::covered::Cover> {
    use agent::covered::{question_cover, Area};
    let scale = window.scale_factor().ok()?;
    let area = |at: tauri::PhysicalPosition<i32>, size: tauri::PhysicalSize<u32>| Area {
        x: f64::from(at.x) / scale,
        y: f64::from(at.y) / scale,
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
    };
    let frame = area(window.outer_position().ok()?, window.outer_size().ok()?);
    let page = area(window.inner_position().ok()?, window.inner_size().ok()?);
    let question = Area {
        x: page.x + left * page.width,
        y: page.y + top * page.height,
        width: width * page.width,
        height: height * page.height,
    };
    question_cover(&frame, &question)
}

/// Stop the program [`agent_request_cover`] named, when the user presses the
/// button for it. A program outside the agent's sandbox is left alone.
#[tauri::command]
pub fn agent_stop_cover(pid: i32) -> bool {
    agent::covered::stop(pid)
}

/// Whether a command only reads in the workspace, so it may run without
/// asking with `read_only` set in its options.
#[tauri::command(async)]
pub fn agent_shell_reads_only(command: String, cwd: Option<String>) -> bool {
    agent::shell_reads_only(&command, cwd.as_deref())
}

#[tauri::command]
pub fn agent_classify_http(method: String, has_auth: bool) -> String {
    agent::classify_http_risk(&method, has_auth).to_string()
}

#[tauri::command(async)]
pub fn policy_load(cwd: String) -> Option<policy::ProjectPolicy> {
    policy::load_for_cwd(std::path::Path::new(&cwd))
}

/* ── Workspace root ──────────────────────────────────────────────────────── */

// Item 6 (default-reach confinement) — migration decision, recorded here next to
// the workspace command so it can't drift from the enforcement:
//
//   * `path = None` (no workspace set) does NOT mean "full filesystem". The
//     authoritative gate `agent::workspace::within_workspace` falls back to
//     the user's $HOME and confines every read /
//     write / shell cwd to it (Sec review H2). The protected credential/system
//     denylist (~/.ssh, ~/.aws, /etc, …) is ALSO enforced inside $HOME. So the
//     agent's DEFAULT reach is already confined to the home folder; there is no
//     unconfined / whole-disk mode to opt out of, and never was on this build.
//   * Because the safe default is already in force in Rust, no migration is
//     needed: EXISTING users keep the exact same effective reach (home folder,
//     minus the denylist) and FRESH installs get it too. Setting a workspace
//     simply NARROWS the reach to a single project — it is always a tightening,
//     never a loosening, so it can't break an existing user.
//   * The misleading "(full filesystem)" UI copy (which implied a whole-disk
//     default) was corrected to "home folder" in the agent toolbar / settings
//     panel so the surfaced scope matches what this gate actually enforces.

/// Event broadcast to every window when the workspace root changes. The payload
/// is the new [`agent::WorkspaceStatus`].
pub const WORKSPACE_CHANGED_EVENT: &str = "workspace-changed";

#[tauri::command]
pub async fn agent_set_workspace(
    path: Option<String>,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    // Off the main thread: clearing the undo stack waits for a running undo.
    tokio::task::spawn_blocking(move || set_workspace(path, app))
        .await
        .map_err(|e| e.to_string())?
}

fn set_workspace(path: Option<String>, app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri::Emitter;
    // One change at a time, so the saved root is the one the agent is on.
    static CHANGE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _change = CHANGE.lock();
    // The root is shared by every run in the process, so a change is refused
    // while a run is using another one. Surface the refusal in the health pill
    // too, then return it (the caller's UI shows it).
    let change = match agent::change_workspace_root(path.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            crate::health::set("workspace", crate::health::HealthState::Degraded, &e);
            return Err(e);
        }
    };
    crate::health::clear("workspace");
    if change.changed {
        // Undo entries belong to the project they were captured in.
        agent::snapshot::clear();
        let _ = app.emit(WORKSPACE_CHANGED_EVENT, agent::workspace_status());
    }
    // Propagate the save error like every other settings writer: otherwise the
    // live agent is on the new root while disk still holds the old one.
    let _guard = crate::settings::lock_for_update();
    let mut s = crate::settings::load_for_update().map_err(|e| e.to_string())?;
    s.workspace_root = change.root.clone();
    crate::settings::save(&s).map_err(|e| e.to_string())?;
    Ok(change.root)
}

#[tauri::command]
pub fn agent_get_workspace() -> Option<String> {
    agent::get_workspace_root()
}

/// Like `agent_get_workspace`, but tells "no folder chosen" apart from "the
/// chosen folder is unavailable".
#[tauri::command]
pub fn agent_workspace_status() -> agent::WorkspaceStatus {
    agent::workspace_status()
}

/// Mark an agent run as started by page load `page` of the calling window.
/// Until `agent_run_end` gets the returned token, the workspace root cannot
/// change. The lease carries the root the run must use.
#[tauri::command]
pub fn agent_run_begin(window: tauri::WebviewWindow, page: String) -> agent::RunLease {
    agent::run_begin(window.label(), &page)
}

/// End one run. `false` means the token was not (or no longer) active.
#[tauri::command]
pub fn agent_run_end(token: String) -> bool {
    agent::run_end(&token)
}

/// Drop the runs that earlier page loads of the calling window left behind
/// (reload or webview crash). Runs of `page`, the caller's own page load, and
/// runs in other windows keep their hold on the workspace. Returns how many
/// were cleared.
#[tauri::command]
pub fn agent_run_reset(window: tauri::WebviewWindow, page: String) -> usize {
    agent::release_earlier_page_runs(window.label(), &page)
}

/* ── RAG (project knowledge) ────────────────────────────────────────── */

#[tauri::command]
pub async fn rag_ingest_folder(
    name: String,
    root: String,
    glob: Option<String>,
) -> Result<rag::IngestReport, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > MAX_RAG_NAME_LEN {
        return Err(format!("name length must be 1..={MAX_RAG_NAME_LEN}"));
    }
    if root.trim().is_empty() {
        return Err("root must not be empty".into());
    }
    // Confine the ingest root to the workspace and
    // refuse protected roots so the agent can't index credential/system dirs
    // (~/.ssh, ~/.aws, the Keychain dir) and exfiltrate them via rag_search.
    // The per-file walk additionally skips protected paths (see rag.rs).
    // The path goes on as given: a corpus's recorded folder, sent back as
    // recorded, is re-indexed only while it is still that very folder.
    agent::confine_ingest_root(std::path::Path::new(&root))?;
    blocking(move || {
        rag::ingest_folder(rag::IngestOpts {
            name: trimmed,
            root,
            glob,
        })
    })
    .await
}

#[tauri::command]
pub async fn rag_search(
    corpus_name: String,
    query: String,
    top_k: Option<u32>,
) -> Result<Vec<rag::RagHit>, String> {
    if query.len() > MAX_RAG_QUERY_LEN {
        return Err(format!("query exceeds {MAX_RAG_QUERY_LEN} chars"));
    }
    let k = top_k.unwrap_or(5);
    blocking(move || rag::search(&corpus_name, &query, k)).await
}

#[tauri::command]
pub async fn rag_list_corpora() -> Result<Vec<rag::CorpusInfo>, String> {
    blocking(rag::list_corpora).await
}

/// Lazy, on-demand staleness check for one corpus (cheap stat-only mtime/size
/// diff vs ingest time). Kept out of `list_corpora` so the corpus list call
/// never walks the filesystem; the RAG panel calls this per row off the render
/// path. `rag::corpus_stale` self-validates the name and returns `Ok(false)`
/// for unknown/missing-root corpora.
#[tauri::command]
pub async fn rag_corpus_stale(name: String) -> Result<bool, String> {
    blocking(move || rag::corpus_stale(&name)).await
}

/// Rebuild ONLY the sparse (FTS5 bm25) hybrid-search index for one corpus from
/// its already-stored chunks — no file walk, no re-embed. Cheap, idempotent,
/// forward-only path to give a legacy corpus the keyword leg of hybrid
/// retrieval without a full re-ingest. Returns the chunk count re-derived.
#[tauri::command]
pub async fn rag_rebuild_hybrid_index(name: String) -> Result<usize, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > MAX_RAG_NAME_LEN {
        return Err(format!("name length must be 1..={MAX_RAG_NAME_LEN}"));
    }
    blocking(move || rag::rebuild_hybrid_index(&trimmed)).await
}

#[tauri::command]
pub async fn rag_delete_corpus(name: String) -> Result<(), String> {
    blocking(move || rag::delete_corpus(&name)).await
}

/* ── Agent audit log ────────────────────────────────────────────────────── */

#[tauri::command]
pub async fn agent_audit_record(entry: agent_audit::AuditEntry) -> Result<(), String> {
    blocking(move || agent_audit::record(entry)).await
}

#[tauri::command]
pub async fn agent_audit_list(
    filter: Option<agent_audit::AuditFilter>,
) -> Result<Vec<agent_audit::AuditRow>, String> {
    let filter = filter.unwrap_or_default();
    blocking(move || agent_audit::list(filter)).await
}

#[tauri::command]
pub async fn agent_audit_purge(days: u32) -> Result<usize, String> {
    blocking(move || agent_audit::purge_older_than(days)).await
}

#[tauri::command]
pub async fn agent_audit_stats() -> Result<agent_audit::AuditStats, String> {
    blocking(agent_audit::stats).await
}

#[tauri::command]
pub async fn agent_session_metrics_record(
    entry: agent_audit::SessionMetricsEntry,
) -> Result<(), String> {
    blocking(move || agent_audit::session_metrics_record(entry)).await
}

#[tauri::command]
pub async fn agent_dashboard_summary(
    filter: Option<agent_audit::AuditFilter>,
) -> Result<agent_audit::DashboardSummary, String> {
    let filter = filter.unwrap_or_default();
    blocking(move || agent_audit::dashboard_summary(filter)).await
}

/* ── extras: file ops + hash + diff + processes ──────────────────────────────
 * Auxiliary tools added so the model isn't forced through `agent_run_shell`
 * (with its per-call approval modal) for every basic file/system task. Each
 * destructive op stays approval-gated (move/copy/delete/kill); read-only
 * ones (list_processes, hash_file, diff_files) don't need a token. */

#[tauri::command]
pub async fn agent_move_path(
    from: String,
    to: String,
    overwrite: Option<bool>,
    approval: String,
) -> Result<agent::extras::FileOpResult, String> {
    verify_bound(
        "agent_move_path",
        &approval,
        ApprovalPayload {
            from: Some(from.clone()),
            to: Some(to.clone()),
            ..Default::default()
        },
    )?;
    agent::extras::move_path(from, to, overwrite.unwrap_or(false)).await
}

#[tauri::command]
pub async fn agent_copy_path(
    from: String,
    to: String,
    overwrite: Option<bool>,
    approval: String,
) -> Result<agent::extras::FileOpResult, String> {
    verify_bound(
        "agent_copy_path",
        &approval,
        ApprovalPayload {
            from: Some(from.clone()),
            to: Some(to.clone()),
            ..Default::default()
        },
    )?;
    agent::extras::copy_path(from, to, overwrite.unwrap_or(false)).await
}

#[tauri::command]
pub async fn agent_delete_path(
    path: String,
    recursive: Option<bool>,
    to_trash: Option<bool>,
    approval: String,
) -> Result<agent::extras::DeleteResult, String> {
    verify_bound(
        "agent_delete_path",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            to_trash,
            ..Default::default()
        },
    )?;
    let recursive = recursive.unwrap_or(false);
    if to_trash == Some(true) {
        return agent::extras::trash_path(path, recursive).await;
    }
    agent::extras::delete_path(path, recursive).await
}

#[tauri::command]
pub async fn agent_make_dir(
    path: String,
    approval: String,
) -> Result<agent::extras::MakeDirResult, String> {
    verify_bound(
        "agent_make_dir",
        &approval,
        ApprovalPayload {
            path: Some(path.clone()),
            ..Default::default()
        },
    )?;
    agent::extras::make_dir(path).await
}

#[tauri::command]
pub async fn agent_hash_file(
    path: String,
    algorithm: Option<String>,
) -> Result<agent::extras::HashResult, String> {
    agent::extras::hash_file(path, algorithm.unwrap_or_else(|| "sha256".into())).await
}

#[tauri::command]
pub async fn agent_diff_files(
    left: String,
    right: String,
) -> Result<agent::extras::DiffResult, String> {
    agent::extras::diff_files(left, right).await
}

#[tauri::command]
pub async fn agent_list_processes(
    filter: Option<String>,
) -> Result<agent::extras::ProcessList, String> {
    agent::extras::list_processes(filter).await
}

/// Which process `agent_kill_process` would signal and how, for the approval
/// window, or why it would refuse. Sends nothing.
#[tauri::command]
pub async fn agent_kill_target(
    pid: i32,
    signal: Option<String>,
) -> Result<agent::extras::KillTarget, String> {
    agent::extras::kill_target(pid, signal)
}

#[tauri::command]
pub async fn agent_kill_process(
    pid: i32,
    signal: Option<String>,
    started: String,
    approval: String,
) -> Result<agent::extras::KillResult, String> {
    // Bound to the signal and to one process: its id and when it started, as
    // `agent_kill_target` reported them for the approval.
    verify_bound(
        "agent_kill_process",
        &approval,
        ApprovalPayload {
            pid: Some(pid),
            signal: signal.clone(),
            started: Some(started.clone()),
            ..Default::default()
        },
    )?;
    agent::extras::kill_process(agent::extras::KillRequest {
        pid,
        signal,
        started,
    })
    .await
}

/* ── snapshot / undo ───────────────────────────────────────────────────────── */

// The undo commands run on the blocking pool, never on the main thread: an
// undo can write a whole folder, and the others wait for the stack it holds.

#[tauri::command]
pub async fn agent_list_undo() -> Result<Vec<agent::snapshot::UndoEntry>, String> {
    tokio::task::spawn_blocking(agent::snapshot::list_undo)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn agent_undo_last(
    approval: String,
    expected: u64,
) -> Result<agent::snapshot::UndoResult, String> {
    // Undo touches the filesystem so we route it through the dangerous-tool
    // gate. The frontend mints the token after a confirmation modal. Bound
    // to a synthetic "undo_last" marker so a token from another family
    // can't be replayed here. Only the entry the confirmation showed
    // (`expected`, from `agent_list_undo`) is reverted.
    verify_bound("agent_undo_last", &approval, ApprovalPayload::default())?;
    tokio::task::spawn_blocking(move || agent::snapshot::undo_newest(expected))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod binding_tests {
    //! Symmetry tests for `binding_for`. Each dangerous tool family that
    //! has an arm in `binding_for` must (a) produce the same SHA-256 for
    //! the same payload across calls, (b) produce a DIFFERENT hash when
    //! any bound field changes, and (c) never silently fall through to
    //! `None` for the arms we've declared.
    //!
    //! A new dangerous tool added to `binding_for` without a matching
    //! entry below will not break anything by itself — but the matching
    //! test in this file will fail to assert non-`None`, which is the
    //! signal to add the row. (Symmetry between mint and consume sides
    //! is checked in `approval::tests`; this file covers the mint side
    //! independently so a refactor that changes `kv` or `sha256_hex`
    //! gets caught before merge.)
    use super::*;

    /// Every tool family that is supposed to have a binding actually
    /// returns `Some(_)` — guards against an accidental `_ => None`
    /// fall-through after a refactor.
    #[test]
    fn declared_tools_all_have_bindings() {
        let p = ApprovalPayload {
            command: Some("ls".into()),
            path: Some("/tmp/x".into()),
            from: Some("/a".into()),
            to: Some("/b".into()),
            url: Some("https://x".into()),
            pid: Some(1),
            signal: Some("TERM".into()),
            text: Some("hi".into()),
            bundle_id: Some("com.x".into()),
            script: Some("say hi".into()),
            title: Some("t".into()),
            body: Some("b".into()),
            mcp_command: Some("/bin/echo".into()),
            mcp_args: Some(vec!["a".into(), "b".into()]),
            mcp_env_keys: Some(vec!["X".into()]),
            mcp_server: Some("srv".into()),
            mcp_tool: Some("tool".into()),
            method: Some("GET".into()),
            headers: None,
            query: None,
            ..Default::default()
        };
        for t in [
            "agent_run_shell",
            "agent_write_file",
            "agent_write_files",
            "agent_edit_file",
            "agent_multi_edit",
            "agent_make_dir",
            "agent_delete_path",
            "agent_open_path_in_editor",
            "agent_format_code",
            "agent_move_path",
            "agent_copy_path",
            "agent_undo_last",
            "agent_kill_process",
            "agent_clipboard_set",
            "agent_open_app",
            "agent_open_result",
            "agent_show_notification",
            "agent_applescript_run",
            "agent_screenshot",
            "agent_cu_screenshot",
            "agent_cu_move",
            "agent_cu_click",
            "agent_cu_drag",
            "agent_cu_scroll",
            "agent_cu_type",
            "agent_cu_key",
            "agent_http_request",
            "agent_web_fetch",
            "agent_web_search",
            "agent_clipboard_get",
            "agent_browser_navigate",
            "agent_browser_click",
            "agent_browser_fill",
            "agent_browser_get_text",
            "agent_browser_screenshot",
            "agent_browser_close",
            "agent_git_commit",
            "agent_call_api",
            "mcp_start_server",
            "mcp_call_tool",
            // Runtime-state mutators — bindings added in audit A08/A25/A38.
            "agent_watch_path",
            "agent_stop_watch",
            "task_cancel",
        ] {
            assert!(
                binding_for(t, &p).is_some(),
                "tool {t} has no binding — declared but fell through to None"
            );
        }
    }

    /// A request approval covers one exact request: changing any part of what is
    /// sent gives a different binding, and map order does not matter.
    #[test]
    fn request_binding_covers_every_part_sent() {
        let map = |pairs: &[(&str, &str)]| {
            Some(
                pairs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect::<std::collections::HashMap<_, _>>(),
            )
        };
        let base = || ApprovalPayload {
            url: Some("svc|/items".into()),
            method: Some("POST".into()),
            headers: map(&[("A", "1"), ("B", "2")]),
            query: map(&[("q", "x")]),
            body: Some("{}".into()),
            ..Default::default()
        };
        for tool in ["agent_call_api", "agent_http_request"] {
            let approved = binding_for(tool, &base());
            assert_eq!(
                approved,
                binding_for(
                    tool,
                    &ApprovalPayload {
                        headers: map(&[("B", "2"), ("A", "1")]),
                        ..base()
                    }
                )
            );
            for changed in [
                ApprovalPayload {
                    url: Some("svc|/other".into()),
                    ..base()
                },
                ApprovalPayload {
                    method: Some("DELETE".into()),
                    ..base()
                },
                ApprovalPayload {
                    headers: map(&[("A", "1"), ("B", "3")]),
                    ..base()
                },
                ApprovalPayload {
                    query: map(&[("q", "y")]),
                    ..base()
                },
                ApprovalPayload {
                    body: Some("{\"a\":1}".into()),
                    ..base()
                },
            ] {
                assert_ne!(approved, binding_for(tool, &changed), "{tool}");
            }
        }
    }

    /// Loading a page, searching and reading the clipboard each refuse a
    /// missing token and one approved for something else.
    #[tokio::test]
    async fn web_and_clipboard_reads_need_their_own_approval() {
        assert!(
            agent_web_fetch("https://example.com/a".into(), String::new(), None, None)
                .await
                .is_err()
        );
        let other = mint_tool_approval(
            "agent_web_fetch".into(),
            Some(ApprovalPayload {
                url: Some("https://example.com/b".into()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(
            agent_web_fetch("https://example.com/a".into(), other, None, None)
                .await
                .is_err()
        );
        assert!(agent_web_search("cats".into(), None, String::new())
            .await
            .is_err());
        assert!(agent_clipboard_get(String::new()).await.is_err());
    }

    /// Two-pass call with identical payloads must produce byte-identical
    /// fingerprints — guards against accidental clock/random in `kv`.
    /// An approved kill is for one signal and one process: not for a later
    /// process that has the same id.
    #[test]
    fn a_kill_is_bound_to_the_process_it_named() {
        let of = |signal: &str, started: &str| {
            binding_for(
                "agent_kill_process",
                &ApprovalPayload {
                    pid: Some(4321),
                    signal: Some(signal.into()),
                    started: Some(started.into()),
                    ..Default::default()
                },
            )
        };
        let named = of("TERM", "1.000001");
        assert!(named.is_some());
        assert_eq!(named, of("TERM", "1.000001"));
        assert_ne!(named, of("KILL", "1.000001"));
        assert_ne!(named, of("TERM", "2.000001"));
    }

    #[test]
    fn binding_is_deterministic() {
        let p = ApprovalPayload {
            path: Some("/tmp/notes.md".into()),
            ..Default::default()
        };
        let a = binding_for("agent_write_file", &p).unwrap();
        let b = binding_for("agent_write_file", &p).unwrap();
        assert_eq!(a, b);
    }

    /// A token for a caged run can't start an uncaged one, and the ordinary
    /// binding is unchanged.
    #[test]
    fn running_without_the_sandbox_is_part_of_the_binding() {
        for tool in ["agent_run_shell", "agent_run_code", "agent_applescript_run"] {
            let caged = ApprovalPayload {
                command: Some("ls".into()),
                text: Some("python".into()),
                script: Some("return 1".into()),
                ..Default::default()
            };
            let uncaged = ApprovalPayload {
                unsandboxed: Some(true),
                ..caged_clone(&caged)
            };
            let not_set = ApprovalPayload {
                unsandboxed: Some(false),
                ..caged_clone(&caged)
            };
            let a = binding_for(tool, &caged).unwrap();
            assert_ne!(a, binding_for(tool, &uncaged).unwrap(), "{tool}");
            assert_eq!(a, binding_for(tool, &not_set).unwrap(), "{tool}");
        }
        assert_eq!(
            binding_for(
                "agent_run_shell",
                &ApprovalPayload {
                    command: Some("ls".into()),
                    ..Default::default()
                }
            ),
            Some(sha256_hex(&kv(&[("command", "ls")])))
        );
    }

    /// What a person allowed beyond the usual rules is part of the approval:
    /// a token for the plain call does not serve the wider one, nor the reverse.
    #[test]
    fn each_wider_permission_is_part_of_its_binding() {
        let plain = || ApprovalPayload {
            command: Some("x".into()),
            path: Some("/w/.env".into()),
            url: Some("http://localhost:3000/".into()),
            text: Some("python".into()),
            contents: Some(vec!["A=1".into()]),
            ..Default::default()
        };
        let ollama = ApprovalPayload {
            use_ollama: Some(true),
            ..plain()
        };
        let local = ApprovalPayload {
            local_app: Some(true),
            ..plain()
        };
        let env = |content: &str| ApprovalPayload {
            new_env: Some(true),
            contents: Some(vec![content.into()]),
            ..plain()
        };
        for (tool, wider) in [
            ("agent_run_shell", &ollama),
            ("agent_run_code", &ollama),
            ("task_create", &ollama),
            ("agent_web_fetch", &local),
            ("agent_browser_navigate", &local),
            ("agent_write_file", &env("A=1")),
            ("agent_write_files", &env("A=1")),
        ] {
            let base = binding_for(tool, &plain());
            assert!(base.is_some(), "{tool}");
            assert_ne!(base, binding_for(tool, wider), "{tool}");
        }
        // The content of a new settings file is bound as well.
        for tool in ["agent_write_file", "agent_write_files"] {
            assert_ne!(
                binding_for(tool, &env("A=1")),
                binding_for(tool, &env("A=2")),
                "{tool}"
            );
        }
    }

    /// Showing a result needs an approval for that very file or address.
    #[tokio::test]
    async fn showing_a_result_needs_its_own_approval() {
        let open = |path: &str, token: String| agent_open_result(Some(path.into()), None, token);
        assert!(open("/w/a.html", String::new()).await.is_err());
        let token = mint_tool_approval(
            "agent_open_result".into(),
            Some(ApprovalPayload {
                path: Some("/w/b.html".into()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(open("/w/a.html", token).await.is_err());
    }

    /// A token for a command nobody was asked about can't be spent on a run
    /// marked as asked, and the other way round.
    #[test]
    fn being_asked_is_part_of_the_shell_binding() {
        let plain = ApprovalPayload {
            command: Some("cat notes.md".into()),
            ..Default::default()
        };
        let asked = ApprovalPayload {
            asked: Some(true),
            ..caged_clone(&plain)
        };
        let not_set = ApprovalPayload {
            asked: Some(false),
            ..caged_clone(&plain)
        };
        // A background task runs the same way.
        for tool in ["agent_run_shell", "task_create"] {
            let a = binding_for(tool, &plain).unwrap();
            assert_ne!(a, binding_for(tool, &asked).unwrap(), "{tool}");
            assert_eq!(a, binding_for(tool, &not_set).unwrap(), "{tool}");
        }
    }

    fn caged_clone(p: &ApprovalPayload) -> ApprovalPayload {
        ApprovalPayload {
            command: p.command.clone(),
            text: p.text.clone(),
            script: p.script.clone(),
            ..Default::default()
        }
    }

    /// Changing any bound field invalidates the previous binding.
    #[test]
    fn path_binding_changes_with_path() {
        let p1 = ApprovalPayload {
            path: Some("/tmp/notes.md".into()),
            ..Default::default()
        };
        let p2 = ApprovalPayload {
            path: Some("/tmp/other.md".into()),
            ..Default::default()
        };
        assert_ne!(
            binding_for("agent_write_file", &p1).unwrap(),
            binding_for("agent_write_file", &p2).unwrap()
        );
    }

    /// `agent_write_files` binds to the SET of paths, sorted, '\n'-joined.
    /// The join helper must make the binding independent of the order the
    /// files were emitted in, and any change to the set must change the hash.
    #[test]
    fn write_files_binding_is_set_based_and_order_invariant() {
        let spec = |p: &str| agent::WriteFileSpec {
            path: p.into(),
            content: String::new(),
        };
        // join_write_files_paths sorts, so order of input is irrelevant.
        assert_eq!(
            join_write_files_paths(&[spec("src/b.rs"), spec("src/a.rs")]),
            join_write_files_paths(&[spec("src/a.rs"), spec("src/b.rs")]),
            "join must be order-invariant",
        );
        // A token approved for {a} must not verify for {a, b}.
        let one = ApprovalPayload {
            path: Some(join_write_files_paths(&[spec("src/a.rs")])),
            ..Default::default()
        };
        let two = ApprovalPayload {
            path: Some(join_write_files_paths(&[
                spec("src/a.rs"),
                spec("src/b.rs"),
            ])),
            ..Default::default()
        };
        assert_ne!(
            binding_for("agent_write_files", &one).unwrap(),
            binding_for("agent_write_files", &two).unwrap()
        );
    }

    /// Shell binding follows `command`, NOT the unrelated `path` field —
    /// a refactor that accidentally cross-wires would be caught here.
    #[test]
    fn shell_binding_follows_command_only() {
        let p_cmd_only = ApprovalPayload {
            command: Some("ls".into()),
            ..Default::default()
        };
        let p_cmd_and_path = ApprovalPayload {
            command: Some("ls".into()),
            path: Some("/tmp".into()),
            ..Default::default()
        };
        assert_eq!(
            binding_for("agent_run_shell", &p_cmd_only).unwrap(),
            binding_for("agent_run_shell", &p_cmd_and_path).unwrap()
        );
        let p_diff_cmd = ApprovalPayload {
            command: Some("rm -rf /".into()),
            ..Default::default()
        };
        assert_ne!(
            binding_for("agent_run_shell", &p_cmd_only).unwrap(),
            binding_for("agent_run_shell", &p_diff_cmd).unwrap()
        );
    }

    /// MCP env_keys are sorted on both sides; the binding must be
    /// invariant under input key order. Infra audit H1 regression test.
    #[test]
    fn mcp_env_keys_order_invariant() {
        let p_abc = ApprovalPayload {
            mcp_command: Some("/usr/local/bin/server".into()),
            mcp_args: Some(vec!["--port".into(), "9000".into()]),
            mcp_env_keys: Some(vec!["A".into(), "B".into(), "C".into()]),
            ..Default::default()
        };
        let p_cba = ApprovalPayload {
            mcp_command: Some("/usr/local/bin/server".into()),
            mcp_args: Some(vec!["--port".into(), "9000".into()]),
            mcp_env_keys: Some(vec!["C".into(), "B".into(), "A".into()]),
            ..Default::default()
        };
        assert_eq!(
            binding_for("mcp_start_server", &p_abc).unwrap(),
            binding_for("mcp_start_server", &p_cba).unwrap()
        );
    }

    /// MCP args are positional — order matters because argv is
    /// semantically ordered. Swapping `--port 9000` to `9000 --port`
    /// must NOT match.
    #[test]
    fn mcp_args_are_position_sensitive() {
        let p1 = ApprovalPayload {
            mcp_command: Some("/x".into()),
            mcp_args: Some(vec!["--port".into(), "9000".into()]),
            ..Default::default()
        };
        let p2 = ApprovalPayload {
            mcp_command: Some("/x".into()),
            mcp_args: Some(vec!["9000".into(), "--port".into()]),
            ..Default::default()
        };
        assert_ne!(
            binding_for("mcp_start_server", &p1).unwrap(),
            binding_for("mcp_start_server", &p2).unwrap()
        );
    }

    /// mcp_call_tool binding follows (server, tool). Swapping either
    /// field invalidates the token; args are intentionally NOT in the
    /// binding (see binding_for comment for the float-format rationale).
    #[test]
    fn mcp_call_tool_binding_follows_server_and_tool() {
        let p_fs_read = ApprovalPayload {
            mcp_server: Some("fs".into()),
            mcp_tool: Some("read_file".into()),
            ..Default::default()
        };
        let p_fs_delete = ApprovalPayload {
            mcp_server: Some("fs".into()),
            mcp_tool: Some("delete_file".into()),
            ..Default::default()
        };
        let p_net_read = ApprovalPayload {
            mcp_server: Some("net".into()),
            mcp_tool: Some("read_file".into()),
            ..Default::default()
        };
        let a = binding_for("mcp_call_tool", &p_fs_read).unwrap();
        let b = binding_for("mcp_call_tool", &p_fs_delete).unwrap();
        let c = binding_for("mcp_call_tool", &p_net_read).unwrap();
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
    }

    /// Notification binding uses both title AND body. Re-review M-NEW-1
    /// regression: previously these were concatenated with `\x1f`, which
    /// allowed title="A\x1fB" + body="" to collide with title="A" +
    /// body="B". `kv()` length-prefixes each field, so this should now
    /// fail to collide.
    #[test]
    fn notification_title_body_are_unambiguous() {
        let p_collision_attempt = ApprovalPayload {
            title: Some("A\u{1f}B".into()),
            body: Some(String::new()),
            ..Default::default()
        };
        let p_legitimate = ApprovalPayload {
            title: Some("A".into()),
            body: Some("B".into()),
            ..Default::default()
        };
        assert_ne!(
            binding_for("agent_show_notification", &p_collision_attempt).unwrap(),
            binding_for("agent_show_notification", &p_legitimate).unwrap()
        );
    }

    /// Unknown tools return None — guard against a typo silently turning
    /// a binding-required tool into an unbound `approval::mint` call.
    #[test]
    fn unknown_tool_returns_none() {
        let p = ApprovalPayload::default();
        assert!(binding_for("agent_definitely_not_a_real_tool", &p).is_none());
        assert!(binding_for("", &p).is_none());
    }
}
