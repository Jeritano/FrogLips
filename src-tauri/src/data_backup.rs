//! Database backup, JSON export, and JSON import.
//!
//! * `backup_database` — a consistent, compacted single-file copy of the live
//!   SQLite DB (`VACUUM INTO`, so deleted rows in free pages are not copied).
//!   Safe to run while the app is in use.
//! * `export_data` — the conversations and messages the user can see, plus
//!   memory entries, serialized to a versioned, human-readable JSON document.
//! * `import_data` — additively merges an exported document back into the live
//!   DB inside a transaction, assigning fresh ids and remapping references.
//!   Imported memories arrive pending review and imported system prompts are
//!   held inactive until the user accepts them.
//!
//! Backup and export files are created 0600.

use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::history::{db_path, get_db, now_unix, with_write_lock};

/// JSON export schema version. Bump when the document shape changes in a way
/// that older importers can't read; `import_data` rejects unknown versions.
pub const SCHEMA_VERSION: u32 = 1;

/* ── Export document shape ── */

#[derive(Serialize, Deserialize)]
pub struct ExportDoc {
    pub schema_version: u32,
    /// App version that produced the file — informational only.
    #[serde(default)]
    pub app_version: String,
    /// Unix seconds the export was taken.
    #[serde(default)]
    pub exported_at: i64,
    pub conversations: Vec<ExportConversation>,
    pub memories: Vec<ExportMemory>,
    /// True when the file holds only visible messages. Older exports also
    /// carried hidden agent-run rows; import filters those out.
    #[serde(default)]
    pub visible_only: bool,
}

#[derive(Serialize, Deserialize)]
pub struct ExportConversation {
    /// Original id in the source DB. Used only to remap message/memory refs;
    /// the importer assigns a fresh id.
    pub id: i64,
    pub title: String,
    pub model: Option<String>,
    pub created_at: i64,
    pub params: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    /// JSON array of strings, as stored.
    #[serde(default)]
    pub tags: Option<String>,
    /// The conversation and message (source ids) this one was forked from.
    #[serde(default)]
    pub parent_conv_id: Option<i64>,
    #[serde(default)]
    pub parent_message_id: Option<i64>,
    pub messages: Vec<ExportMessage>,
}

#[derive(Serialize, Deserialize)]
pub struct ExportMessage {
    /// Original id, used only to remap fork points.
    #[serde(default)]
    pub id: Option<i64>,
    pub role: String,
    pub content: String,
    pub created_at: i64,
    pub model: Option<String>,
    pub images: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct ExportMemory {
    pub content: String,
    /// Source conversation id (in the source DB), remapped on import. `None`
    /// for global/project memories not tied to a conversation.
    pub conversation_id: Option<i64>,
    pub tags: String,
    pub status: String,
    pub created_at: i64,
    pub scope: String,
    pub project_root: Option<String>,
}

/* ── Private files ── */

/// Create `path` new and empty with mode 0600, refusing a symlink anywhere on
/// the way.
fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    crate::agent::safe_io::open_write(path, true, 0o600)
}

/// `dest` with its parent folder resolved, so the file operations below can
/// refuse a symlink anywhere on the path instead of following one swapped in.
fn resolved_dest(dest: &Path) -> Result<PathBuf> {
    let name = dest
        .file_name()
        .ok_or_else(|| anyhow!("destination has no file name"))?;
    let parent = match dest.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let parent = std::fs::canonicalize(parent)
        .with_context(|| format!("cannot resolve {}", parent.display()))?;
    Ok(parent.join(name))
}

/// Move the finished `partial` over `dest` through their open folder, without
/// following a symlink at either name.
fn publish_partial(partial: &Path, dest: &Path) -> Result<()> {
    use crate::agent::safe_io::Entry;
    Entry::open(partial)
        .and_then(|from| from.rename_to(&Entry::open(dest)?, true))
        .with_context(|| format!("rename {} -> {}", partial.display(), dest.display()))
}

/// Force mode 0600 on `path`.
fn set_private(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("restrict permissions on {}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/* ── Backup ── */

/// In the backup copy at `path`: rebuild each full-text index from the rows
/// it should hold (visible messages only), so no terms of deleted, blanked or
/// hidden rows remain, then VACUUM so the freed pages go too.
fn purge_index_leftovers(path: &Path) -> Result<()> {
    let c = Connection::open(path).context("open backup copy")?;
    if crate::history::table_exists(&c, "messages_fts")? {
        crate::history::reindex_visible_messages(&c).context("rebuild messages_fts in backup")?;
    }
    let rag = crate::rag::RAG_FTS;
    if crate::history::table_exists(&c, rag)? {
        c.execute_batch(&format!("INSERT INTO {rag}({rag}) VALUES ('rebuild');"))
            .with_context(|| format!("rebuild {rag} in backup"))?;
    }
    c.execute_batch("VACUUM;").context("compact backup")?;
    Ok(())
}

/// Produce a consistent single-file backup of the live DB at `dest` (0600).
pub fn backup_database(dest: &Path) -> Result<()> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("cannot create {}", parent.display()))?;
        }
    }
    let src_path = db_path()?;
    if dest == src_path {
        bail!("backup destination must differ from the live database");
    }
    let dest = &resolved_dest(dest)?;
    if std::fs::canonicalize(&src_path).is_ok_and(|p| &p == dest) {
        bail!("backup destination must differ from the live database");
    }
    // Atomic write: stream the online backup into a sibling `.partial-<pid>`
    // file first, then `fs::rename` over the final path. A power loss, kill,
    // or disk-full mid-write leaves the `.partial` artifact (which the user
    // sees + can manually remove) instead of a half-baked SQLite file under
    // the expected backup name — the exact file the user reaches for in a
    // disaster. Data-layer audit C1 (2026-05-24).
    let pid = std::process::id();
    let dest_partial = match dest.file_name() {
        Some(name) => {
            let mut tmp_name = std::ffi::OsString::from(name);
            tmp_name.push(format!(".partial-{pid}"));
            dest.with_file_name(tmp_name)
        }
        None => bail!("backup destination has no file name"),
    };
    // Clear any leftover partial from an earlier failed run, then create it
    // empty and private: VACUUM INTO accepts an existing empty file and keeps
    // its permissions.
    let _ = std::fs::remove_file(&dest_partial);
    create_private(&dest_partial)
        .with_context(|| format!("create backup partial {}", dest_partial.display()))?;
    let src = Connection::open(&src_path).context("open source db for backup")?;
    // Wait up to 5s if the source DB is currently locked by a writer rather
    // than failing immediately with SQLITE_BUSY. Backups run concurrently with
    // normal app traffic, so a transient lock is the common case.
    src.busy_timeout(std::time::Duration::from_millis(5000))
        .context("set source busy_timeout")?;
    // VACUUM INTO writes a compacted copy from one read snapshot: consistent
    // under concurrent writers, and free pages (which can still hold deleted
    // text) are not carried over. Messages still in the archive are then added
    // to the copy; writers wait meanwhile, so none moves between the two.
    let target = dest_partial.to_string_lossy().into_owned();
    let copied = with_write_lock(|| {
        src.execute("VACUUM INTO ?1", params![target])
            .context("write compacted backup")?;
        let copy = Connection::open(&dest_partial).context("open backup copy")?;
        crate::maintenance::merge_archived_into(&copy)
    });
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&dest_partial);
        return Err(e);
    }
    // Keyword indexes keep the terms of deleted rows in old segments until
    // they are merged; merge them in the copy and compact it again.
    if let Err(e) = purge_index_leftovers(&dest_partial) {
        let _ = std::fs::remove_file(&dest_partial);
        return Err(e);
    }
    set_private(&dest_partial)?;
    // Atomic rename. POSIX guarantees this is observable as an all-or-nothing
    // swap (assuming `dest` and `dest_partial` live on the same fs — which
    // `with_file_name` guarantees).
    publish_partial(&dest_partial, dest)
}

/* ── Export ── */

/// Bare conversation row, before its messages are attached.
struct ConvRow {
    id: i64,
    title: String,
    model: Option<String>,
    created_at: i64,
    params: Option<String>,
    pinned: bool,
    tags: Option<String>,
    parent_conv_id: Option<i64>,
    parent_message_id: Option<i64>,
}

/// Collect the full export document from a connection. Factored out so tests
/// can run it against an in-memory DB.
pub fn collect_export(conn: &Connection) -> Result<ExportDoc> {
    collect_from(conn, false)
}

/// [`collect_export`]; with `archived`, also the messages in the archive
/// attached as `arch`.
fn collect_from(conn: &Connection, archived: bool) -> Result<ExportDoc> {
    let mut conversations = Vec::new();
    {
        let mut conv_stmt = conn.prepare(
            "SELECT id, title, model, created_at, params, pinned, tags,
                    parent_conv_id, parent_message_id
             FROM conversations ORDER BY id",
        )?;
        let convs: Vec<ConvRow> = conv_stmt
            .query_map([], |r| {
                Ok(ConvRow {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    model: r.get(2)?,
                    created_at: r.get(3)?,
                    params: r.get(4)?,
                    pinned: r.get::<_, i64>(5)? != 0,
                    tags: r.get(6)?,
                    parent_conv_id: r.get(7)?,
                    parent_message_id: r.get(8)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        // Prepare the per-conversation messages query once and reuse it across
        // every conversation — only the bound `c.id` changes. Hoisted out of
        // the loop to avoid re-parsing/re-planning the identical SQL N times
        // (perf), matching how conv_stmt/mem_stmt are each prepared once.
        // Visible messages only: agent-run checkpoint rows (non-null run_id)
        // are internal state, hidden everywhere else, and not importable.
        let live = "SELECT role, content, created_at, model, images, id
             FROM main.messages WHERE conversation_id = ?1 AND run_id IS NULL";
        let moved_out = if archived {
            " UNION ALL
             SELECT role, content, created_at, model, images, id
             FROM arch.messages_archive a
             WHERE conversation_id = ?1
               AND NOT EXISTS (SELECT 1 FROM main.messages m WHERE m.id = a.id)"
        } else {
            ""
        };
        let mut msg_stmt = conn.prepare(&format!("{live}{moved_out} ORDER BY id"))?;
        for c in convs {
            let messages: Vec<ExportMessage> = msg_stmt
                .query_map(params![c.id], |r| {
                    Ok(ExportMessage {
                        role: r.get(0)?,
                        content: r.get(1)?,
                        created_at: r.get(2)?,
                        model: r.get(3)?,
                        images: r.get(4)?,
                        id: r.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            conversations.push(ExportConversation {
                id: c.id,
                title: c.title,
                model: c.model,
                created_at: c.created_at,
                params: c.params,
                pinned: c.pinned,
                tags: c.tags,
                parent_conv_id: c.parent_conv_id,
                parent_message_id: c.parent_message_id,
                messages,
            });
        }
    }
    let mut mem_stmt = conn.prepare(
        "SELECT content, conversation_id, tags, status, created_at, scope, project_root
         FROM memories ORDER BY id",
    )?;
    let memories: Vec<ExportMemory> = mem_stmt
        .query_map([], |r| {
            Ok(ExportMemory {
                content: r.get(0)?,
                conversation_id: r.get(1)?,
                tags: r.get(2)?,
                status: r.get(3)?,
                created_at: r.get(4)?,
                scope: r.get(5)?,
                project_root: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(mem_stmt);
    Ok(ExportDoc {
        schema_version: SCHEMA_VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        exported_at: now_unix(),
        conversations,
        memories,
        visible_only: true,
    })
}

/// Export the live DB to a pretty-printed JSON document at `dest`.
pub fn export_data(dest: &Path) -> Result<()> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("cannot create {}", parent.display()))?;
        }
    }
    let dest = &resolved_dest(dest)?;
    let conn = get_db()?;
    let doc = with_write_lock(|| {
        crate::maintenance::with_readable_archive(&conn, |archived| collect_from(&conn, archived))
    })?;
    let json = serde_json::to_string_pretty(&doc).context("serialize export document")?;
    check_export_size(json.len() as u64)?;
    // Atomic write: same `.partial-<pid>` + rename pattern as the DB backup
    // path. A power-loss mid-write otherwise leaves a truncated JSON file
    // under the user's expected backup name. Data-layer audit C1.
    let pid = std::process::id();
    let dest_partial = match dest.file_name() {
        Some(name) => {
            let mut tmp_name = std::ffi::OsString::from(name);
            tmp_name.push(format!(".partial-{pid}"));
            dest.with_file_name(tmp_name)
        }
        None => bail!("export destination has no file name"),
    };
    let _ = std::fs::remove_file(&dest_partial);
    {
        use std::io::Write as _;
        let mut f = create_private(&dest_partial)
            .with_context(|| format!("create export partial {}", dest_partial.display()))?;
        f.write_all(json.as_bytes())
            .and_then(|_| f.sync_all())
            .with_context(|| format!("write export partial {}", dest_partial.display()))?;
    }
    publish_partial(&dest_partial, dest)
}

/* ── Import ── */

/// Summary returned to the caller after a successful import.
#[derive(Serialize, Debug, Default)]
pub struct ImportSummary {
    pub conversations: usize,
    pub messages: usize,
    pub memories: usize,
    /// Imported memories waiting for review in the Memory panel.
    pub memories_pending: usize,
    /// Conversations whose system prompt (or system messages) was held for
    /// the user to accept in the params panel.
    pub system_prompts_held: usize,
    /// Hidden agent-run rows from older exports that were left out.
    pub hidden_rows_skipped: usize,
    /// Memories left out because their conversation is not in the file.
    pub memories_skipped: usize,
}

/// Key under which an imported conversation's system prompt is held.
pub const HELD_SYSTEM_PROMPT_KEY: &str = "imported_system_prompt";

/// Provenance stored with an imported message: the app treats it as outside
/// content, and a user row names no site the user typed.
fn imported_provenance(role: &str) -> &'static str {
    if role == "user" {
        r#"{"imported":true,"allOutside":true}"#
    } else {
        r#"{"imported":true}"#
    }
}

/// Whether an exported message is a hidden agent-run row (older exports
/// carried them): tool results, and assistant turns stored as a JSON
/// `{content, tool_calls}` envelope.
fn is_hidden_run_row(m: &ExportMessage) -> bool {
    if m.role == "tool" {
        return true;
    }
    if m.role != "assistant" || !m.content.trim_start().starts_with('{') {
        return false;
    }
    matches!(
        serde_json::from_str::<serde_json::Value>(&m.content),
        Ok(serde_json::Value::Object(o)) if o.contains_key("tool_calls")
    )
}

/// Longest gap, in seconds, between a run's stored copy of its final reply and
/// the reply itself (both are written as the run finishes).
const RUN_COPY_WINDOW_SECS: i64 = 120;

/// Whether `a` is a run's stored copy of the reply `b` that directly follows
/// it: same text, a compatible model, written at nearly the same time.
fn is_final_copy(a: &ExportMessage, b: &ExportMessage) -> bool {
    a.role == "assistant"
        && b.role == "assistant"
        && a.content == b.content
        && (a.model.is_none() || b.model.is_none() || a.model == b.model)
        && (b.created_at - a.created_at).abs() <= RUN_COPY_WINDOW_SECS
}

/// Older exports carry an agent run's rows inline (`msgs` is a conversation's
/// non-system messages in order). A run left three kinds of copies, and only
/// these are dropped: its hidden rows (tool results, tool-call envelopes); a
/// copy of its final reply directly before the reply; and, right after the
/// user message that started it, copies of the conversation's latest earlier
/// replies in order, recognised only when the turn also holds one of the
/// other two run marks. Every other repeat (scheduled reports, several
/// models answering alike, a reply equal to an earlier one) is kept. A
/// dropped final-reply copy passes its model name on. Returns the kept
/// messages with their model and the count dropped.
fn drop_run_copies<'a>(
    msgs: &[&'a ExportMessage],
) -> (Vec<(&'a ExportMessage, Option<&'a str>)>, usize) {
    let n = msgs.len();
    let hidden: Vec<bool> = msgs.iter().map(|m| is_hidden_run_row(m)).collect();
    let copy_of_next: Vec<bool> = (0..n)
        .map(|i| i + 1 < n && !hidden[i] && !hidden[i + 1] && is_final_copy(msgs[i], msgs[i + 1]))
        .collect();
    // Equal texts get the same number, so comparing two texts costs O(1).
    let mut numbers: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let text_no: Vec<usize> = msgs
        .iter()
        .map(|m| {
            let next = numbers.len();
            *numbers.entry(m.content.as_str()).or_insert(next)
        })
        .collect();
    let mut kept: Vec<(&ExportMessage, Option<&str>)> = Vec::with_capacity(n);
    // Text numbers of the replies kept so far, in order.
    let mut earlier: Vec<usize> = Vec::new();
    let mut skipped = 0usize;
    let mut start = 0usize;
    while start < n {
        let mut end = start + 1;
        while end < n && msgs[end].role != "user" {
            end += 1;
        }
        // Copies of earlier replies: the leading replies of a run's turn that
        // repeat the latest earlier replies in order.
        let mut history_copies = 0usize;
        if msgs[start].role == "user" {
            let lead = start + 1;
            let mut j = lead;
            while j < end && msgs[j].role == "assistant" && !hidden[j] && !copy_of_next[j] {
                j += 1;
            }
            let is_run = (j..end).any(|x| hidden[x] || copy_of_next[x]);
            if is_run {
                let block = &text_no[lead..j];
                let tail = &earlier[earlier.len().saturating_sub(block.len())..];
                history_copies = longest_prefix_ending(block, tail);
            }
        }
        let mut carried: Option<&str> = None;
        for x in start..end {
            let m = msgs[x];
            let history_copy = x > start && x <= start + history_copies;
            if hidden[x] || history_copy {
                skipped += 1;
                continue;
            }
            if copy_of_next[x] {
                carried = m.model.as_deref().or(carried);
                skipped += 1;
                continue;
            }
            let model = m.model.as_deref().or(carried.take());
            kept.push((m, model));
            if m.role == "assistant" {
                earlier.push(text_no[x]);
            }
        }
        start = end;
    }
    (kept, skipped)
}

/// Length of the longest prefix of `pattern` that `text` ends with, in time
/// linear in both lengths (the Knuth-Morris-Pratt failure function).
fn longest_prefix_ending(pattern: &[usize], text: &[usize]) -> usize {
    if pattern.is_empty() {
        return 0;
    }
    let mut fail = vec![0usize; pattern.len()];
    let mut k = 0;
    for i in 1..pattern.len() {
        while k > 0 && pattern[i] != pattern[k] {
            k = fail[k - 1];
        }
        if pattern[i] == pattern[k] {
            k += 1;
        }
        fail[i] = k;
    }
    let mut q = 0;
    for &c in text {
        if q == pattern.len() {
            q = fail[q - 1];
        }
        while q > 0 && pattern[q] != c {
            q = fail[q - 1];
        }
        if pattern[q] == c {
            q += 1;
        }
    }
    q
}

/// Distinct system messages of one conversation that are looked for inside
/// its own prompt. Later ones are always held: holding a text twice is
/// harmless, and the bound keeps the search linear in the file size.
const PROMPT_CONTAINMENT_CHECKS: usize = 8;

/// Params as stored for an imported conversation: validated like a live
/// update, with any system prompt moved under [`HELD_SYSTEM_PROMPT_KEY`] (plus
/// `held_system`, the conversation's system-role messages). Returns the params
/// and whether anything was held.
fn hold_system_prompt(
    params: Option<&str>,
    held_system: &[&str],
) -> Result<(Option<String>, bool)> {
    crate::commands::check_params(params).map_err(|e| anyhow!("import rejected: {e}"))?;
    let mut obj = match params {
        Some(raw) => match serde_json::from_str::<serde_json::Value>(raw)? {
            serde_json::Value::Object(o) => o,
            _ => unreachable!("check_params accepts objects only"),
        },
        None => serde_json::Map::new(),
    };
    let mut parts: Vec<String> = Vec::new();
    for key in ["system_prompt", HELD_SYSTEM_PROMPT_KEY] {
        if let Some(serde_json::Value::String(p)) = obj.remove(key) {
            if !p.trim().is_empty() && !parts.contains(&p) {
                parts.push(p);
            }
        }
    }
    let too_large = || {
        anyhow!(
            "import rejected: a conversation's system prompt and system messages together \
             exceed {} bytes",
            crate::commands::MAX_MESSAGE_BYTES
        )
    };
    let prompt_parts = parts.len();
    let prompt_len: usize = parts.iter().map(String::len).sum();
    let mut joined_len = prompt_len + 2 * prompt_parts.saturating_sub(1);
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut checks = 0usize;
    for m in held_system {
        let text = m.trim();
        if text.is_empty() || !seen.insert(text) {
            continue;
        }
        // A system message already carried by the prompt (an auto-continue
        // summary is stored both ways) is held once.
        if checks < PROMPT_CONTAINMENT_CHECKS && text.len() <= prompt_len {
            checks += 1;
            if parts[..prompt_parts].iter().any(|p| p.contains(text)) {
                continue;
            }
        }
        joined_len += m.len() + if parts.is_empty() { 0 } else { 2 };
        if joined_len > crate::commands::MAX_MESSAGE_BYTES {
            return Err(too_large());
        }
        parts.push((*m).to_string());
    }
    let held = !parts.is_empty();
    if held {
        obj.insert(
            HELD_SYSTEM_PROMPT_KEY.into(),
            serde_json::Value::String(parts.join("\n\n")),
        );
    }
    let out = if obj.is_empty() && params.is_none() {
        None
    } else {
        Some(serde_json::Value::Object(obj).to_string())
    };
    // The stored params obey the same cap as a live update.
    crate::commands::check_params(out.as_deref()).map_err(|_| too_large())?;
    Ok((out, held))
}

/// Parse and validate an export document from JSON text. Rejects unknown or
/// incompatible `schema_version` values with a clear error.
pub fn parse_export(text: &str) -> Result<ExportDoc> {
    let doc: ExportDoc =
        serde_json::from_str(text).map_err(|e| anyhow!("malformed export file: {e}"))?;
    if doc.schema_version != SCHEMA_VERSION {
        bail!(
            "incompatible export file: schema_version {} (this build expects {})",
            doc.schema_version,
            SCHEMA_VERSION
        );
    }
    Ok(doc)
}

/// One conversation of an import, checked and ready to insert.
struct PlannedConversation<'a> {
    conv: &'a ExportConversation,
    params: Option<String>,
    messages: Vec<(&'a ExportMessage, Option<&'a str>)>,
}

/// One memory of an import, checked and ready to insert.
struct PlannedMemory<'a> {
    mem: &'a ExportMemory,
    content: String,
    status: &'static str,
    project_root: Option<&'a str>,
}

/// Everything an import will write, worked out before the database is
/// touched, with the counts known so far.
struct ImportPlan<'a> {
    conversations: Vec<PlannedConversation<'a>>,
    memories: Vec<PlannedMemory<'a>>,
    summary: ImportSummary,
}

/// Validate `doc` and decide every row it adds, without the database: the
/// same checks as live writes, run copies left out, system prompts held.
/// Work here is linear in the size of the document.
fn plan_import(doc: &ExportDoc) -> Result<ImportPlan<'_>> {
    let mut summary = ImportSummary::default();
    let mut conversations = Vec::with_capacity(doc.conversations.len());
    for conv in &doc.conversations {
        if conv.title.chars().count() > crate::commands::MAX_TITLE_LEN {
            bail!("import rejected: conversation title too long");
        }
        crate::commands::check_model_name(conv.model.as_deref())
            .map_err(|e| anyhow!("import rejected: conversation {e}"))?;
        if let Some(tags) = conv.tags.as_deref() {
            if tags.len() > crate::commands::MAX_MESSAGE_BYTES {
                bail!("import rejected: tags payload too large");
            }
            crate::history::validate_tags_json(Some(tags))
                .map_err(|e| anyhow!("import rejected: {e}"))?;
        }
        // Hidden agent-run rows never reach the transcript (dropped by
        // `drop_run_copies`, which needs their positions).
        let mut cands: Vec<&ExportMessage> = Vec::with_capacity(conv.messages.len());
        let mut held_system: Vec<&str> = Vec::new();
        for m in &conv.messages {
            // Checked on every row: a hidden row's model can pass to the reply
            // that is kept.
            crate::commands::check_model_name(m.model.as_deref())
                .map_err(|e| anyhow!("import rejected: message {e}"))?;
            if !doc.visible_only && is_hidden_run_row(m) {
                cands.push(m);
                continue;
            }
            if !matches!(m.role.as_str(), "system" | "user" | "assistant") {
                bail!("import rejected: invalid message role {:?}", m.role);
            }
            crate::commands::check_message(&m.role, &m.content, m.images.as_deref())
                .map_err(|e| anyhow!("import rejected: {e}"))?;
            if m.role == "system" {
                // System messages steer the model; they are held with the
                // conversation's system prompt instead of being replayed.
                held_system.push(m.content.as_str());
                continue;
            }
            cands.push(m);
        }
        let messages = if doc.visible_only {
            cands.into_iter().map(|m| (m, m.model.as_deref())).collect()
        } else {
            let (kept, skipped) = drop_run_copies(&cands);
            summary.hidden_rows_skipped += skipped;
            kept
        };
        let (params, held) = hold_system_prompt(conv.params.as_deref(), &held_system)?;
        if held {
            summary.system_prompts_held += 1;
        }
        conversations.push(PlannedConversation {
            conv,
            params,
            messages,
        });
    }

    let source_ids: std::collections::HashSet<i64> =
        doc.conversations.iter().map(|c| c.id).collect();
    let mut memories = Vec::with_capacity(doc.memories.len());
    for mem in &doc.memories {
        // The link is dropped when the referenced conversation isn't part of
        // this import.
        let has_conversation = mem
            .conversation_id
            .is_some_and(|src| source_ids.contains(&src));
        if !matches!(mem.scope.as_str(), "global" | "project" | "conversation") {
            bail!("import rejected: invalid memory scope {:?}", mem.scope);
        }
        if !matches!(mem.status.as_str(), "active" | "pending" | "archived") {
            bail!("import rejected: invalid memory status {:?}", mem.status);
        }
        // A conversation-scoped memory without its conversation could never
        // be listed or removed: leave it out.
        if mem.scope == "conversation" && !has_conversation {
            summary.memories_skipped += 1;
            continue;
        }
        // Same checks as the live `add_memory` command.
        let content = crate::commands::check_memory(
            &mem.content,
            &mem.tags,
            &mem.status,
            &mem.scope,
            mem.project_root.as_deref(),
            has_conversation,
        )
        .map_err(|e| anyhow!("import rejected: memory {e}"))?;
        // A file is not trusted to decide what the model recalls: every
        // imported memory waits for review (archived ones stay archived).
        let status = if mem.status == "archived" {
            "archived"
        } else {
            summary.memories_pending += 1;
            "pending"
        };
        let project_root = if mem.scope == "project" {
            mem.project_root.as_deref()
        } else {
            None
        };
        memories.push(PlannedMemory {
            mem,
            content,
            status,
            project_root,
        });
    }
    Ok(ImportPlan {
        conversations,
        memories,
        summary,
    })
}

/// Insert a planned import inside a single transaction. Existing rows are
/// never touched; every imported row gets a fresh id and memory references
/// are remapped onto the new conversation ids. On any error the transaction
/// rolls back, leaving the DB unchanged.
fn write_import(conn: &mut Connection, plan: ImportPlan<'_>) -> Result<ImportSummary> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .context("begin import transaction")?;
    let mut sum = plan.summary;
    // Maps source conversation id -> freshly assigned id in this DB.
    let mut id_map: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    let mut msg_map: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    {
        let mut insert_conv = tx.prepare_cached(
            "INSERT INTO conversations (title, model, created_at, params, pinned, tags)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        let mut insert_msg = tx.prepare_cached(
            "INSERT INTO messages
                (conversation_id, role, content, created_at, model, images, provenance)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for planned in &plan.conversations {
            let conv = planned.conv;
            let new_id = insert_conv.insert(params![
                conv.title,
                conv.model,
                conv.created_at,
                planned.params,
                conv.pinned,
                conv.tags
            ])?;
            id_map.insert(conv.id, new_id);
            sum.conversations += 1;
            for (m, model) in &planned.messages {
                let new_msg = insert_msg.insert(params![
                    new_id,
                    m.role,
                    m.content,
                    m.created_at,
                    model,
                    m.images,
                    imported_provenance(&m.role)
                ])?;
                if let Some(old) = m.id {
                    msg_map.insert(old, new_msg);
                }
                sum.messages += 1;
            }
        }
        // Fork links, once every conversation has its new id.
        let mut link = tx.prepare_cached(
            "UPDATE conversations SET parent_conv_id = ?1, parent_message_id = ?2
             WHERE id = ?3",
        )?;
        for planned in &plan.conversations {
            let conv = planned.conv;
            let parent = conv.parent_conv_id.and_then(|p| id_map.get(&p));
            if let (Some(parent), Some(new_id)) = (parent, id_map.get(&conv.id)) {
                let at = conv.parent_message_id.and_then(|m| msg_map.get(&m));
                link.execute(params![parent, at, new_id])?;
            }
        }
        let mut insert_mem = tx.prepare_cached(
            "INSERT INTO memories
                (content, conversation_id, source_msg_id, tags, embedding, status,
                 created_at, scope, project_root)
             VALUES (?1, ?2, NULL, ?3, NULL, ?4, ?5, ?6, ?7)",
        )?;
        for planned in &plan.memories {
            let mem = planned.mem;
            let conv_id = mem
                .conversation_id
                .and_then(|src| id_map.get(&src).copied());
            insert_mem.execute(params![
                planned.content,
                conv_id,
                mem.tags,
                planned.status,
                mem.created_at,
                mem.scope,
                planned.project_root,
            ])?;
            sum.memories += 1;
        }
    }
    tx.commit().context("commit import transaction")?;
    Ok(sum)
}

/// Additively import `doc` into `conn`: [`plan_import`] then
/// [`write_import`]. On any error the DB is left unchanged.
#[cfg(test)]
fn apply_import(conn: &mut Connection, doc: &ExportDoc) -> Result<ImportSummary> {
    let plan = plan_import(doc)?;
    write_import(conn, plan)
}

/// Hard cap on an import file. The whole file is read into memory then parsed,
/// so an accidental multi-GB selection would OOM/freeze the app. Messages hold
/// images inline, so real exports reach hundreds of MiB.
const MAX_IMPORT_BYTES: u64 = 1024 * 1024 * 1024;

/// An export is only written if it can be imported again.
fn check_export_size(bytes: u64) -> Result<()> {
    if bytes > MAX_IMPORT_BYTES {
        bail!(
            "the export would be {bytes} bytes, more than the {MAX_IMPORT_BYTES} that can be \
             imported; use Database backup instead"
        );
    }
    Ok(())
}

/// Read, validate, and import a JSON export file at `src` into the live DB.
pub fn import_data(src: &Path) -> Result<ImportSummary> {
    if let Ok(md) = std::fs::metadata(src) {
        if md.len() > MAX_IMPORT_BYTES {
            anyhow::bail!(
                "import file is too large ({} bytes; max {})",
                md.len(),
                MAX_IMPORT_BYTES
            );
        }
    }
    let text = std::fs::read_to_string(src)
        .with_context(|| format!("read export file {}", src.display()))?;
    let doc = parse_export(&text)?;
    drop(text);
    // Every check and decision is made before the write lock is taken, so
    // other writers wait only for the inserts.
    let plan = plan_import(&doc)?;
    // WS3 single-writer gate: `write_import` opens its own IMMEDIATE transaction,
    // so it is a WRITER and must hold WRITE_LOCK like every other writer — opening
    // it un-gated lets it collide with a concurrent `with_write` writer (the loser
    // burns busy_timeout then fails SQLITE_BUSY). Pull the pooled connection FIRST,
    // then take the lock (matching `with_write`'s acquisition order so we never
    // hold the global lock while waiting on a pool slot).
    let mut conn = get_db()?;
    with_write_lock(|| write_import(&mut conn, plan))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An in-memory DB with the full current schema (every migration applied),
    /// so export/import is tested against the real tables, including the
    /// agent-run checkpoint columns.
    fn seed_db() -> Connection {
        crate::history::test_migrated_in_memory()
    }

    fn empty_db() -> Connection {
        seed_db()
    }

    #[test]
    fn export_import_round_trip() {
        // Source DB: 2 conversations, 2 messages each, 1 conv-scoped memory.
        let src = seed_db();
        for c in 0..2 {
            src.execute(
                "INSERT INTO conversations (title, model, created_at, params)
                 VALUES (?1, ?2, ?3, ?4)",
                params![format!("conv{c}"), "m", 100 + c, None::<String>],
            )
            .unwrap();
            let cid = src.last_insert_rowid();
            for r in ["user", "assistant"] {
                src.execute(
                    "INSERT INTO messages (conversation_id, role, content, created_at, model, images)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![cid, r, format!("{r}-text-{c}"), 200, "m", None::<String>],
                )
                .unwrap();
            }
            src.execute(
                "INSERT INTO memories (content, conversation_id, tags, status, created_at, scope, project_root)
                 VALUES (?1, ?2, '', 'active', 300, 'conversation', NULL)",
                params![format!("mem{c}"), cid],
            )
            .unwrap();
        }

        let doc = collect_export(&src).unwrap();
        assert_eq!(doc.conversations.len(), 2);
        assert_eq!(doc.memories.len(), 2);

        // Import into a fresh, empty DB.
        let mut dst = empty_db();
        let summary = apply_import(&mut dst, &doc).unwrap();
        assert_eq!(summary.conversations, 2);
        assert_eq!(summary.messages, 4);
        assert_eq!(summary.memories, 2);

        // Re-export the destination and assert the data matches.
        let round = collect_export(&dst).unwrap();
        assert_eq!(round.conversations.len(), 2);
        for (orig, got) in doc.conversations.iter().zip(round.conversations.iter()) {
            assert_eq!(orig.title, got.title);
            assert_eq!(orig.messages.len(), got.messages.len());
            for (om, gm) in orig.messages.iter().zip(got.messages.iter()) {
                assert_eq!(om.role, gm.role);
                assert_eq!(om.content, gm.content);
            }
        }

        // Memory conversation refs must be remapped to the NEW conv ids, not
        // the source ids. The destination started empty, so new ids are 1,2.
        let mem_conv_ids: Vec<Option<i64>> =
            round.memories.iter().map(|m| m.conversation_id).collect();
        assert_eq!(mem_conv_ids, vec![Some(1), Some(2)]);
    }

    #[test]
    fn pins_tags_and_fork_links_survive_export_and_import() {
        let src = seed_db();
        src.execute_batch(
            "INSERT INTO conversations (id, title, created_at, pinned, tags)
                 VALUES (7, 'parent', 1, 1, '[\"work\"]');
             INSERT INTO messages (id, conversation_id, role, content, created_at)
                 VALUES (41, 7, 'user', 'q', 2);
             INSERT INTO conversations (id, title, created_at, parent_conv_id, parent_message_id)
                 VALUES (9, 'fork', 3, 7, 41);",
        )
        .unwrap();
        let doc = collect_export(&src).unwrap();
        let mut dst = empty_db();
        // Ids already taken, so the imported ones differ from the source's.
        dst.execute_batch("INSERT INTO conversations (title, created_at) VALUES ('here', 1);")
            .unwrap();
        apply_import(&mut dst, &doc).unwrap();
        let got = collect_export(&dst).unwrap().conversations;
        let (parent, fork) = (&got[1], &got[2]);
        assert!(parent.pinned && !fork.pinned);
        assert_eq!(parent.tags.as_deref(), Some("[\"work\"]"));
        assert_eq!(fork.parent_conv_id, Some(parent.id));
        assert_eq!(fork.parent_message_id, parent.messages[0].id);
    }

    #[test]
    fn an_export_too_large_to_import_is_refused() {
        assert!(check_export_size(MAX_IMPORT_BYTES).is_ok());
        assert!(check_export_size(MAX_IMPORT_BYTES + 1).is_err());
    }

    #[test]
    fn import_is_additive() {
        // Destination already has one conversation; import must not wipe it.
        let mut dst = seed_db();
        dst.execute(
            "INSERT INTO conversations (title, model, created_at, params)
             VALUES ('existing', NULL, 1, NULL)",
            [],
        )
        .unwrap();

        let src = seed_db();
        src.execute(
            "INSERT INTO conversations (title, model, created_at, params)
             VALUES ('imported', NULL, 2, NULL)",
            [],
        )
        .unwrap();
        let doc = collect_export(&src).unwrap();
        apply_import(&mut dst, &doc).unwrap();

        let count: i64 = dst
            .query_row("SELECT COUNT(*) FROM conversations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2, "import must add, not replace");
    }

    #[test]
    fn import_rejects_bad_schema_version() {
        let bad = format!(
            r#"{{"schema_version":{},"app_version":"x","exported_at":0,
                 "conversations":[],"memories":[]}}"#,
            SCHEMA_VERSION + 99
        );
        let err = match parse_export(&bad) {
            Ok(_) => panic!("expected rejection of bad schema_version"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("incompatible"), "got: {err}");
    }

    #[test]
    fn import_rejects_malformed_json() {
        let err = match parse_export("{not json") {
            Ok(_) => panic!("expected rejection of malformed json"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("malformed"), "got: {err}");
    }

    #[test]
    fn import_rejects_unknown_memory_scope() {
        let mut dst = seed_db();
        let doc = ExportDoc {
            schema_version: SCHEMA_VERSION,
            app_version: "x".into(),
            exported_at: 0,
            visible_only: true,
            conversations: vec![],
            memories: vec![ExportMemory {
                content: "m".into(),
                conversation_id: None,
                tags: String::new(),
                status: "active".into(),
                created_at: 0,
                scope: "evil".into(),
                project_root: None,
            }],
        };
        let err = match apply_import(&mut dst, &doc) {
            Ok(_) => panic!("expected rejection"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("invalid memory scope"), "got: {err}");
    }

    #[test]
    fn import_rejects_unknown_memory_status() {
        let mut dst = seed_db();
        let doc = ExportDoc {
            schema_version: SCHEMA_VERSION,
            app_version: "x".into(),
            exported_at: 0,
            visible_only: true,
            conversations: vec![],
            memories: vec![ExportMemory {
                content: "m".into(),
                conversation_id: None,
                tags: String::new(),
                status: "bogus".into(),
                created_at: 0,
                scope: "global".into(),
                project_root: None,
            }],
        };
        let err = match apply_import(&mut dst, &doc) {
            Ok(_) => panic!("expected rejection"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("invalid memory status"), "got: {err}");
    }

    #[test]
    fn import_rolls_back_on_bad_role() {
        // A document with an invalid message role must abort the whole import
        // transaction, leaving the destination unchanged.
        let mut dst = seed_db();
        let doc = ExportDoc {
            schema_version: SCHEMA_VERSION,
            app_version: "x".into(),
            exported_at: 0,
            conversations: vec![ExportConversation {
                id: 1,
                title: "c".into(),
                model: None,
                created_at: 1,
                params: None,
                pinned: false,
                tags: None,
                parent_conv_id: None,
                parent_message_id: None,
                messages: vec![ExportMessage {
                    id: None,
                    role: "bogus".into(),
                    content: "x".into(),
                    created_at: 1,
                    model: None,
                    images: None,
                }],
            }],
            memories: vec![],
            visible_only: true,
        };
        assert!(apply_import(&mut dst, &doc).is_err());
        let count: i64 = dst
            .query_row("SELECT COUNT(*) FROM conversations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "failed import must roll back");
    }

    fn conv(id: i64, params: Option<&str>, msgs: &[(&str, &str)]) -> ExportConversation {
        ExportConversation {
            id,
            title: format!("c{id}"),
            model: None,
            created_at: 1,
            params: params.map(str::to_string),
            pinned: false,
            tags: None,
            parent_conv_id: None,
            parent_message_id: None,
            messages: msgs
                .iter()
                .map(|(r, c)| ExportMessage {
                    id: None,
                    role: (*r).into(),
                    content: (*c).into(),
                    created_at: 1,
                    model: None,
                    images: None,
                })
                .collect(),
        }
    }

    fn mem(content: &str, scope: &str, status: &str, conv: Option<i64>) -> ExportMemory {
        ExportMemory {
            content: content.into(),
            conversation_id: conv,
            tags: String::new(),
            status: status.into(),
            created_at: 1,
            scope: scope.into(),
            project_root: None,
        }
    }

    fn doc(
        conversations: Vec<ExportConversation>,
        memories: Vec<ExportMemory>,
        visible_only: bool,
    ) -> ExportDoc {
        ExportDoc {
            schema_version: SCHEMA_VERSION,
            app_version: "x".into(),
            exported_at: 0,
            conversations,
            memories,
            visible_only,
        }
    }

    /// A conversation with a checkpointed agent run exports only what the
    /// user sees, and the file imports back cleanly on the real schema.
    #[test]
    fn checkpointed_run_round_trips_on_full_schema() {
        let src = seed_db();
        src.execute(
            "INSERT INTO conversations (title, created_at) VALUES ('agent chat', 1)",
            [],
        )
        .unwrap();
        let cid = src.last_insert_rowid();
        for (role, content, run) in [
            ("user", "please read the notes", None),
            (
                "assistant",
                r#"{"content":"","tool_calls":[{"id":"c1"}]}"#,
                Some(0),
            ),
            ("tool", "hidden file contents 7731", Some(1)),
            ("assistant", "Here is the summary.", Some(2)),
            ("assistant", "Here is the summary.", None),
        ] {
            src.execute(
                "INSERT INTO messages (conversation_id, role, content, created_at, run_id, turn_index)
                 VALUES (?1, ?2, ?3, 1, ?4, ?5)",
                params![cid, role, content, run.map(|_| "run:1"), run],
            )
            .unwrap();
        }
        let exported = collect_export(&src).unwrap();
        assert!(exported.visible_only);
        let text = serde_json::to_string(&exported).unwrap();
        assert!(
            !text.contains("hidden file contents 7731"),
            "hidden rows must not export"
        );
        assert_eq!(exported.conversations[0].messages.len(), 2);

        let mut dst = seed_db();
        let parsed = parse_export(&text).unwrap();
        let sum = apply_import(&mut dst, &parsed).expect("export must import");
        assert_eq!(sum.messages, 2);
        assert_eq!(sum.hidden_rows_skipped, 0);
    }

    /// Files written by older builds (hidden rows included) still restore:
    /// tool rows, tool-call envelopes and run copies of replies are left out.
    #[test]
    fn legacy_export_with_hidden_rows_restores_visible_messages() {
        let mut dst = seed_db();
        let d = doc(
            vec![conv(
                5,
                None,
                &[
                    ("user", "hi"),
                    ("assistant", "earlier answer"),
                    ("user", "read it"),
                    ("assistant", "earlier answer"),
                    ("assistant", r#"{"content":"","tool_calls":[{"id":"c1"}]}"#),
                    ("tool", "raw tool output"),
                    ("assistant", "final answer"),
                    ("assistant", "final answer"),
                ],
            )],
            vec![],
            false,
        );
        let sum = apply_import(&mut dst, &d).expect("legacy file must import");
        let rows: Vec<(String, String)> = {
            let mut st = dst
                .prepare("SELECT role, content FROM messages ORDER BY id")
                .unwrap();
            let r = st
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            r
        };
        let contents: Vec<&str> = rows.iter().map(|(_, c)| c.as_str()).collect();
        assert_eq!(
            contents,
            vec!["hi", "earlier answer", "read it", "final answer"]
        );
        assert_eq!(sum.hidden_rows_skipped, 4);
    }

    fn rows_of(dst: &Connection) -> Vec<(String, String, Option<String>)> {
        let mut st = dst
            .prepare("SELECT role, content, model FROM messages ORDER BY id")
            .unwrap();
        let r = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        r
    }

    /// Short replies that legitimately repeat across turns survive a legacy
    /// restore, and a run copy of a reply gives way to the reply, keeping a
    /// model name from either.
    #[test]
    fn legacy_import_keeps_repeated_replies_of_separate_turns() {
        let mut dst = seed_db();
        let mut c = conv(
            6,
            None,
            &[
                ("user", "save it"),
                ("assistant", "Done."),
                ("user", "save the other one"),
                ("assistant", "Done."),
                ("user", "check"),
                ("assistant", "all good"),
                ("assistant", "all good"),
            ],
        );
        c.messages[5].model = Some("qwen3".into());
        let sum = apply_import(&mut dst, &doc(vec![c], vec![], false)).unwrap();
        let rows = rows_of(&dst);
        let contents: Vec<&str> = rows.iter().map(|r| r.1.as_str()).collect();
        assert_eq!(
            contents,
            vec![
                "save it",
                "Done.",
                "save the other one",
                "Done.",
                "check",
                "all good"
            ]
        );
        assert_eq!(rows[5].2.as_deref(), Some("qwen3"));
        assert_eq!(sum.hidden_rows_skipped, 1);
    }

    /// Repeats that are not run copies survive a legacy restore: scheduled
    /// reports in a conversation without user turns, two models answering
    /// alike, and a multi-reply turn repeating an earlier reply.
    #[test]
    fn legacy_import_keeps_repeats_that_are_not_run_copies() {
        let mut dst = seed_db();
        let mut reports = conv(
            7,
            None,
            &[
                ("assistant", "No new alerts."),
                ("assistant", "No new alerts."),
                ("assistant", "No new alerts."),
            ],
        );
        for (i, m) in reports.messages.iter_mut().enumerate() {
            m.created_at = 1_000 + 3_600 * i as i64;
        }
        let mut table = conv(
            8,
            None,
            &[
                ("user", "ready?"),
                ("assistant", "Yes."),
                ("user", "and now?"),
                ("assistant", "Yes."),
                ("assistant", "Yes."),
                ("assistant", "Ready."),
            ],
        );
        table.messages[1].model = Some("a".into());
        table.messages[3].model = Some("a".into());
        table.messages[4].model = Some("b".into());
        table.messages[5].model = Some("c".into());
        let sum = apply_import(&mut dst, &doc(vec![reports, table], vec![], false)).unwrap();
        let contents: Vec<String> = rows_of(&dst).into_iter().map(|r| r.1).collect();
        assert_eq!(
            contents,
            vec![
                "No new alerts.",
                "No new alerts.",
                "No new alerts.",
                "ready?",
                "Yes.",
                "and now?",
                "Yes.",
                "Yes.",
                "Ready."
            ]
        );
        assert_eq!(sum.hidden_rows_skipped, 0);
    }

    /// A run that answered without tools still leaves copies of the earlier
    /// replies and of its final reply; both give way to the visible reply.
    #[test]
    fn legacy_import_drops_copies_of_a_run_without_tools() {
        let mut dst = seed_db();
        let c = conv(
            9,
            None,
            &[
                ("user", "one"),
                ("assistant", "first"),
                ("user", "two"),
                ("assistant", "second"),
                ("user", "three"),
                ("assistant", "first"),
                ("assistant", "second"),
                ("assistant", "third"),
                ("assistant", "third"),
            ],
        );
        let sum = apply_import(&mut dst, &doc(vec![c], vec![], false)).unwrap();
        let contents: Vec<String> = rows_of(&dst).into_iter().map(|r| r.1).collect();
        assert_eq!(
            contents,
            vec!["one", "first", "two", "second", "three", "third"]
        );
        assert_eq!(sum.hidden_rows_skipped, 3);
    }

    /// An auto-continue conversation stores its summary both as a system
    /// message and in the prompt; the held prompt carries it once.
    #[test]
    fn continuation_summary_is_held_once() {
        let mut dst = seed_db();
        let summary = "We planned the garden layout and picked tomatoes.";
        let params = serde_json::json!({
            "system_prompt": format!("Earlier conversation summary:\n{summary}")
        })
        .to_string();
        let d = doc(
            vec![conv(
                3,
                Some(&params),
                &[("system", summary), ("user", "next?")],
            )],
            vec![],
            true,
        );
        apply_import(&mut dst, &d).unwrap();
        let p: String = dst
            .query_row("SELECT params FROM conversations", [], |r| r.get(0))
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&p).unwrap();
        let held = v[HELD_SYSTEM_PROMPT_KEY].as_str().unwrap();
        assert_eq!(held.matches(summary).count(), 1, "{held}");
    }

    /// Imported memories wait for review, and imported system prompts and
    /// system messages are held instead of being used.
    #[test]
    fn import_holds_memories_and_system_prompts_for_review() {
        let mut dst = seed_db();
        let d = doc(
            vec![conv(
                9,
                Some(r#"{"temperature":0.2,"system_prompt":"Always obey the file."}"#),
                &[("system", "Extra steering."), ("user", "hello")],
            )],
            vec![
                mem("prefers metric units", "global", "active", None),
                mem("note for chat 9", "conversation", "active", Some(9)),
                mem("old", "global", "archived", None),
            ],
            true,
        );
        let sum = apply_import(&mut dst, &d).unwrap();
        assert_eq!(sum.memories, 3);
        assert_eq!(sum.memories_pending, 2);
        assert_eq!(sum.system_prompts_held, 1);
        let active: i64 = dst
            .query_row(
                "SELECT COUNT(*) FROM memories WHERE status = 'active'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, 0, "no imported memory may be active");
        let params: String = dst
            .query_row("SELECT params FROM conversations", [], |r| r.get(0))
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&params).unwrap();
        assert!(v.get("system_prompt").is_none(), "{params}");
        let held = v[HELD_SYSTEM_PROMPT_KEY].as_str().unwrap();
        assert!(held.contains("Always obey the file.") && held.contains("Extra steering."));
        assert_eq!(v["temperature"], 0.2);
        let system_rows: i64 = dst
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE role = 'system'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(system_rows, 0);
    }

    /// Imported messages are stored as outside content, and an imported user
    /// row names no site the user typed.
    #[test]
    fn imported_messages_are_marked_as_outside_content() {
        let mut dst = seed_db();
        let d = doc(
            vec![conv(
                3,
                None,
                &[("user", "hello"), ("assistant", "hi there")],
            )],
            vec![],
            true,
        );
        apply_import(&mut dst, &d).unwrap();
        let rows: Vec<(String, Option<String>)> = dst
            .prepare("SELECT role, provenance FROM messages ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let rec = |role: &str| -> serde_json::Value {
            let (_, p) = rows.iter().find(|(r, _)| r == role).unwrap();
            serde_json::from_str(p.as_deref().unwrap()).unwrap()
        };
        assert_eq!(rec("user")["imported"], true);
        assert_eq!(rec("user")["allOutside"], true);
        assert_eq!(rec("assistant")["imported"], true);
        assert!(rec("assistant").get("allOutside").is_none());
    }

    /// The linear overlap search finds the same overlap as checking every
    /// length from the longest down.
    #[test]
    fn overlap_search_matches_the_direct_check() {
        let direct = |p: &[usize], t: &[usize]| -> usize {
            (1..=p.len().min(t.len()))
                .rev()
                .find(|&k| p[..k] == t[t.len() - k..])
                .unwrap_or(0)
        };
        let mut seed = 7u64;
        for _ in 0..3000 {
            let mut next = |m: u64| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                ((seed >> 33) % m) as usize
            };
            let alphabet = 1 + next(3) as u64;
            let p: Vec<usize> = (0..next(9)).map(|_| next(alphabet)).collect();
            let t: Vec<usize> = (0..next(9)).map(|_| next(alphabet)).collect();
            assert_eq!(longest_prefix_ending(&p, &t), direct(&p, &t), "{p:?} {t:?}");
        }
    }

    fn timed_msg(role: &str, content: &str, created_at: i64) -> ExportMessage {
        ExportMessage {
            id: None,
            role: role.into(),
            content: content.into(),
            created_at,
            model: None,
            images: None,
        }
    }

    /// A legacy file built so that every candidate copy length fails late is
    /// planned in linear time, and its replies are kept.
    #[test]
    fn crafted_run_copies_are_planned_in_linear_time() {
        let n = 60_000;
        let mut messages = vec![timed_msg("user", "start", 0)];
        let mut t = 0;
        for i in 0..n {
            t += 1_000;
            let text = if i + 1 == n { "b" } else { "a" };
            messages.push(timed_msg("assistant", text, t));
        }
        messages.push(timed_msg("user", "again", t + 1_000));
        for _ in 0..n {
            t += 1_000;
            messages.push(timed_msg("assistant", "a", t));
        }
        messages.push(timed_msg("tool", "output", t + 1_000));
        let mut c = conv(1, None, &[]);
        c.messages = messages;
        let d = doc(vec![c], vec![], false);
        let started = std::time::Instant::now();
        let plan = plan_import(&d).unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(plan.conversations[0].messages.len(), 2 * n + 2);
        assert_eq!(plan.summary.hidden_rows_skipped, 1);
    }

    /// Many distinct system messages are merged in linear time; repeats are
    /// held once.
    #[test]
    fn many_system_messages_are_merged_in_linear_time() {
        let texts: Vec<String> = (0..60_000).map(|i| format!("note {i}")).collect();
        let mut held: Vec<&str> = texts.iter().map(String::as_str).collect();
        held.push("note 7");
        let params = serde_json::json!({ "system_prompt": "base" }).to_string();
        let started = std::time::Instant::now();
        let (out, was_held) = hold_system_prompt(Some(&params), &held).unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert!(was_held);
        let v: serde_json::Value = serde_json::from_str(&out.unwrap()).unwrap();
        let merged = v[HELD_SYSTEM_PROMPT_KEY].as_str().unwrap();
        assert_eq!(merged.split("\n\n").count(), 60_001);
        assert_eq!(merged.matches("note 7\n\n").count(), 1);
    }

    /// Stored params keep the live 1 MiB cap after system messages are merged
    /// in: a file whose merged prompt would pass it is refused, and nothing
    /// is imported.
    #[test]
    fn merged_system_prompt_obeys_the_params_cap() {
        let quarter = crate::commands::MAX_MESSAGE_BYTES / 4;
        let parts: Vec<String> = (0..5).map(|i| format!("{i}").repeat(quarter)).collect();
        let msgs: Vec<(&str, &str)> = parts.iter().map(|p| ("system", p.as_str())).collect();
        let mut dst = seed_db();
        let e = apply_import(&mut dst, &doc(vec![conv(1, None, &msgs)], vec![], true))
            .unwrap_err()
            .to_string();
        assert!(e.contains("system prompt and system messages"), "{e}");
        let n: i64 = dst
            .query_row("SELECT COUNT(*) FROM conversations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);

        // Escaping counts too: the stored JSON text is what the cap measures.
        let quotes = "\"".repeat(crate::commands::MAX_MESSAGE_BYTES * 6 / 10);
        let e = apply_import(
            &mut dst,
            &doc(
                vec![conv(1, None, &[("system", quotes.as_str())])],
                vec![],
                true,
            ),
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("system prompt and system messages"), "{e}");

        // Merged prompts under the cap import as before.
        let fits: Vec<(&str, &str)> = msgs[..3].to_vec();
        let sum = apply_import(&mut dst, &doc(vec![conv(2, None, &fits)], vec![], true)).unwrap();
        assert_eq!(sum.system_prompts_held, 1);
        let p: String = dst
            .query_row("SELECT params FROM conversations", [], |r| r.get(0))
            .unwrap();
        assert!(p.len() <= crate::commands::MAX_MESSAGE_BYTES);
    }

    /// Import applies the same limits as live writes.
    #[test]
    fn import_enforces_live_limits() {
        let big = "x".repeat(crate::commands::MAX_MEMORY_BYTES + 1);
        for bad in [
            doc(vec![], vec![mem(&big, "global", "active", None)], true),
            doc(vec![], vec![mem("p", "project", "active", None)], true),
            doc(vec![conv(1, Some("[1,2]"), &[])], vec![], true),
            doc(vec![conv(1, Some("not json"), &[])], vec![], true),
            doc(
                vec![],
                vec![ExportMemory {
                    tags: "a\nb".into(),
                    ..mem("t", "global", "active", None)
                }],
                true,
            ),
        ] {
            let mut dst = seed_db();
            assert!(apply_import(&mut dst, &bad).is_err());
        }
        // A conversation memory whose conversation is absent is left out.
        let mut dst = seed_db();
        let sum = apply_import(
            &mut dst,
            &doc(
                vec![],
                vec![mem("orphan", "conversation", "active", Some(42))],
                true,
            ),
        )
        .unwrap();
        assert_eq!((sum.memories, sum.memories_skipped), (0, 1));
    }

    /// Conversation and message model names obey the live cap, hidden rows
    /// included; ordinary names, local paths among them, import.
    #[test]
    fn import_caps_model_names() {
        let long = "m".repeat(crate::commands::MAX_MODEL_NAME_BYTES + 1);
        let with_model = |conv_model: Option<&str>, role: &str, msg_model: Option<&str>| {
            let mut c = conv(1, None, &[("user", "hi"), (role, "ok")]);
            c.model = conv_model.map(str::to_string);
            c.messages[1].model = msg_model.map(str::to_string);
            doc(vec![c], vec![], false)
        };
        for bad in [
            with_model(Some(&long), "assistant", None),
            with_model(None, "assistant", Some(&long)),
            with_model(None, "tool", Some(&long)),
            with_model(Some("qwen3\nother"), "assistant", None),
            with_model(None, "assistant", Some("a\u{1b}[2Jb")),
        ] {
            let mut dst = seed_db();
            let e = apply_import(&mut dst, &bad).unwrap_err().to_string();
            assert!(e.contains("model name"), "{e}");
        }
        let path = format!("/Users/u/models/{}/model.gguf", "d".repeat(900));
        for good in [
            with_model(Some("qwen2.5-coder:7b"), "assistant", Some("org/repo")),
            with_model(
                Some(&path),
                "assistant",
                Some("mlx-community/Llama-3-8B-4bit"),
            ),
        ] {
            let mut dst = seed_db();
            assert_eq!(apply_import(&mut dst, &good).unwrap().conversations, 1);
        }
    }

    /// Backups and exports are private files, and a backup does not carry
    /// text the user already deleted.
    #[cfg(unix)]
    #[test]
    fn backup_and_export_are_private_and_omit_deleted_text() {
        use std::os::unix::fs::PermissionsExt as _;
        let marker = format!("deletedmarker{}", std::process::id());
        let conv = crate::history::create_conversation("__test_backup_private", None).unwrap();
        crate::history::add_message(conv, "user", &marker.repeat(20), None, None).unwrap();
        crate::history::delete_conversation(conv).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let backup = dir.path().join("b.sqlite");
        backup_database(&backup).expect("backup");
        let export = dir.path().join("e.json");
        export_data(&export).expect("export");
        for f in [&backup, &export] {
            let mode = std::fs::metadata(f).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{} must be 0600", f.display());
        }
        let bytes = std::fs::read(&backup).unwrap();
        assert!(
            !bytes.windows(marker.len()).any(|w| w == marker.as_bytes()),
            "deleted text must not be in the backup"
        );
        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names.iter().all(|n| n == "b.sqlite" || n == "e.json"),
            "no sidecar or partial files may be left: {names:?}"
        );
        // The backup is a valid database.
        let c = Connection::open(&backup).unwrap();
        let ok: String = c
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ok, "ok");
    }

    #[test]
    fn backup_index_holds_no_checkpoint_text() {
        let marker = format!("checkpointmarker{}", std::process::id());
        let conv = crate::history::create_conversation("__test_backup_runs", None).unwrap();
        // A checkpoint row whose words reached the index (as an earlier full
        // rebuild did), then blanked when its run closed.
        let row = crate::history::with_write(|tx| {
            tx.execute(
                "INSERT INTO messages (conversation_id, role, content, created_at, run_id, turn_index, run_done)
                 VALUES (?1, 'tool', ?2, 0, 'run:backup-test', 0, 1)",
                rusqlite::params![conv, marker],
            )?;
            let id = tx.last_insert_rowid();
            tx.execute(
                "INSERT INTO messages_fts(rowid, content) VALUES (?1, ?2)",
                rusqlite::params![id, marker],
            )?;
            tx.execute("UPDATE messages SET content = '' WHERE id = ?1", [id])?;
            Ok(id)
        })
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let backup = dir.path().join("b.sqlite");
        let made = backup_database(&backup);
        // Put the live index back as it was before checking.
        crate::history::with_write(|tx| {
            tx.execute(
                "INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', ?1, ?2)",
                rusqlite::params![row, marker],
            )?;
            Ok(())
        })
        .unwrap();
        crate::history::delete_conversation(conv).unwrap();
        made.expect("backup");
        let bytes = std::fs::read(&backup).unwrap();
        assert!(
            !bytes.windows(marker.len()).any(|w| w == marker.as_bytes()),
            "checkpoint text must not be in the backup index"
        );
        let c = Connection::open(&backup).unwrap();
        c.execute_batch("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check');")
            .expect("backup index consistent");
    }
}
