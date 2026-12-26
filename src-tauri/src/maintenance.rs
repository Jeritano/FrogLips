//! DB / storage maintenance agent (WS4, 2026-06-13).
//!
//! A periodic, fail-open housekeeper for the live SQLite DB. Every phase is
//! best-effort: a failure is logged via diagnostics, the phase is skipped, and
//! the next phase still runs. The headline guarantee is **never lose chat
//! history** — old messages move out only when the settings file asks for it,
//! to a cold attached DB, never hard-deleted. Otherwise a pass puts any moved
//! earlier back into their chats.
//!
//! Phases (in order):
//!   1. caps — trim audit / perf / session-metrics ledgers to their row caps.
//!   2. archive — with `archive_messages` on, move messages older than
//!      `archive_age_days` (for conversations with NO recent activity) to
//!      `db.archive.sqlite` in one IMMEDIATE transaction; with it off, move
//!      every archived message back.
//!   3. reclaim — `ANALYZE`, FTS `optimize`, then the WAL is emptied
//!      (`wal_checkpoint(TRUNCATE)`, brief and retried while readers hold it).
//!      Full `VACUUM` is NEVER run here — only via the explicit opt-in command.
//!   4. report — bytes before/after + rows archived/trimmed per phase.
//!
//! Safety: the archive move uses the WS3 single-writer gate, so it can never
//! interleave with a live append; conversations with activity inside
//! `active_window_secs` are excluded entirely; reads are never blocked except
//! by the opt-in VACUUM.

use anyhow::{Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::path::PathBuf;

use crate::history::{self, get_db, now_unix};
use crate::settings::MaintenanceConfig;

/// Row caps for the bounded ledgers. These mirror the self-trim caps the
/// writers already enforce (agent_audit 50k, model_perf 5k) plus the NEW
/// agent_session_metrics cap this agent owns.
const AGENT_AUDIT_CAP: i64 = 50_000;
const MODEL_PERF_CAP: i64 = 5_000;
const AGENT_SESSION_METRICS_CAP: i64 = 50_000;

/// What triggered a maintenance pass — surfaced in the report + diagnostics so
/// a scheduled pass is distinguishable from an explicit user-initiated one.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    /// The app-lifetime scheduler timer.
    Scheduled,
    /// A light pass kicked off shortly after boot.
    Boot,
    /// The user pressed "Optimize now".
    Manual,
    /// The user pressed "Reclaim disk (VACUUM)".
    Vacuum,
}

/// Per-phase outcome. `skipped` carries the reason a fail-open phase bailed.
#[derive(Debug, Clone, Default, Serialize)]
pub struct PhaseResult {
    pub ran: bool,
    pub skipped_reason: Option<String>,
    /// Rows affected by this phase (trimmed or archived), when meaningful.
    pub rows: i64,
}

/// Cheap storage stats — bytes on disk + row counts. Read-only, never locks
/// anything beyond a normal pooled read.
#[derive(Debug, Clone, Default, Serialize)]
pub struct MaintenanceStats {
    pub db_bytes: i64,
    pub wal_bytes: i64,
    pub archive_bytes: i64,
    pub conversations: i64,
    pub messages: i64,
    pub messages_archived: i64,
    pub agent_audit_rows: i64,
    pub model_perf_rows: i64,
    pub agent_session_metrics_rows: i64,
}

/// Full report from a `run_maintenance` pass.
#[derive(Debug, Clone, Serialize)]
pub struct MaintenanceReport {
    pub trigger: Trigger,
    pub started_at: i64,
    pub duration_ms: u128,
    pub bytes_before: i64,
    pub bytes_after: i64,
    pub caps: PhaseResult,
    pub archive: PhaseResult,
    pub reclaim: PhaseResult,
    /// True if a full VACUUM ran (only via the explicit command).
    pub vacuumed: bool,
}

/* ── Paths ── */

/// Path to the cold archive DB, a sibling of the live DB.
pub(crate) fn archive_db_path() -> Result<PathBuf> {
    let live = history::db_path()?;
    Ok(live.with_file_name("db.archive.sqlite"))
}

/// File size in bytes, or 0 if the file is absent / unstattable (fail-open).
fn file_bytes(path: &PathBuf) -> i64 {
    std::fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0)
}

/// Total live-DB footprint: main file + WAL sidecar.
fn live_bytes() -> i64 {
    let Ok(live) = history::db_path() else {
        return 0;
    };
    let mut wal = live.clone().into_os_string();
    wal.push("-wal");
    file_bytes(&live) + file_bytes(&PathBuf::from(wal))
}

/* ── Stats (read-only, cheap) ── */

pub fn stats() -> Result<MaintenanceStats> {
    let conn = get_db()?;
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0) };

    let live = history::db_path()?;
    let mut wal = live.clone().into_os_string();
    wal.push("-wal");

    // Archived count comes from the attached archive DB if it exists. Done in a
    // short read-only attach so the count is accurate without keeping the
    // archive attached on every pooled connection.
    let messages_archived = count_archived().unwrap_or(0);

    Ok(MaintenanceStats {
        db_bytes: file_bytes(&live),
        wal_bytes: file_bytes(&PathBuf::from(wal)),
        archive_bytes: archive_db_path().map(|p| file_bytes(&p)).unwrap_or(0),
        conversations: count("SELECT COUNT(*) FROM conversations"),
        messages: count("SELECT COUNT(*) FROM messages"),
        messages_archived,
        agent_audit_rows: count("SELECT COUNT(*) FROM agent_audit"),
        model_perf_rows: count("SELECT COUNT(*) FROM model_perf_samples"),
        agent_session_metrics_rows: count("SELECT COUNT(*) FROM agent_session_metrics"),
    })
}

/// Count rows in the archive DB's `messages_archive` table, attaching it
/// read-only for the duration. Returns 0 if the archive doesn't exist yet.
fn count_archived() -> Result<i64> {
    let archive = archive_db_path()?;
    if !archive.exists() {
        return Ok(0);
    }
    let conn = get_db()?;
    attach_archive_scope(&conn, |c| {
        let exists: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM arch.sqlite_master \
                 WHERE type='table' AND name='messages_archive'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if exists == 0 {
            return Ok(0);
        }
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM arch.messages_archive", [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        Ok(n)
    })
}

/// Attach the archive DB as `arch`, run `f`, then detach — even on error.
/// ATTACH/DETACH can't run inside a transaction, so callers pass plain reads or
/// arrange writes via `with_write` separately. Used by stats + restore.
fn attach_archive_scope<T>(
    conn: &rusqlite::Connection,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T>,
) -> Result<T> {
    let archive = archive_db_path()?;
    let archive_str = archive.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("ATTACH DATABASE '{archive_str}' AS arch"))
        .context("attach archive db")?;
    let out = f(conn);
    // Best-effort detach — never mask the inner result with a detach error.
    let _ = conn.execute_batch("DETACH DATABASE arch");
    out
}

/* ── Phase 1: caps ── */

/// Range-delete-by-id trim keeping the newest `cap` rows of `table`. Mirrors
/// agent_audit's self-trim — a contiguous PK sweep, a no-op below the cap.
/// Runs inside the single-writer gate. Returns rows deleted.
fn trim_table(table: &'static str, cap: i64) -> Result<i64> {
    // The table name is a compile-time constant (never user input), so the
    // format is injection-safe.
    history::with_write(|tx| {
        let n = tx.execute(
            &format!(
                "DELETE FROM {table} WHERE id < \
                 (SELECT id FROM {table} ORDER BY id DESC LIMIT 1 OFFSET ?1)"
            ),
            params![cap - 1],
        )?;
        Ok(n as i64)
    })
}

fn run_caps_phase() -> PhaseResult {
    let mut total = 0i64;
    for (table, cap) in [
        ("agent_audit", AGENT_AUDIT_CAP),
        ("model_perf_samples", MODEL_PERF_CAP),
        ("agent_session_metrics", AGENT_SESSION_METRICS_CAP),
    ] {
        match trim_table(table, cap) {
            Ok(n) => total += n,
            Err(e) => {
                crate::diagnostics::warn_with(
                    "maintenance",
                    &format!("caps trim failed for {table} — skipped"),
                    serde_json::json!({ "table": table, "error": e.to_string() }),
                );
                // fail-open: continue to the next table.
            }
        }
    }
    // Agent-run checkpoints: close stale unfinished runs, trim old ones.
    match history::cleanup_finished_runs() {
        Ok(n) => total += n as i64,
        Err(e) => crate::diagnostics::warn_with(
            "maintenance",
            "run checkpoint cleanup failed — skipped",
            serde_json::json!({ "error": e.to_string() }),
        ),
    }
    PhaseResult {
        ran: true,
        skipped_reason: None,
        rows: total,
    }
}

/* ── Phase 2: archive-not-delete ── */

/// Ensure the archive DB exists and carries the `messages_archive` table. The
/// table mirrors `messages` plus a `conversation_title` snapshot (so a restored
/// message keeps context even if the source conversation was later deleted) and
/// an `archived_at` stamp. Created lazily on first archive.
fn ensure_archive_schema(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS arch.messages_archive (
            id INTEGER PRIMARY KEY,
            conversation_id INTEGER NOT NULL,
            conversation_title TEXT,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            model TEXT,
            images TEXT,
            archived_at INTEGER NOT NULL,
            provenance TEXT
         );
         CREATE INDEX IF NOT EXISTS arch.idx_messages_archive_conv
            ON messages_archive(conversation_id);
         CREATE INDEX IF NOT EXISTS arch.idx_messages_archive_archived_at
            ON messages_archive(archived_at);",
    )
    .context("create messages_archive table")?;
    if !archive_has_provenance(conn)? {
        conn.execute_batch("ALTER TABLE arch.messages_archive ADD COLUMN provenance TEXT")
            .context("add the archive provenance column")?;
    }
    Ok(())
}

/// Whether the attached archive records each message's provenance.
fn archive_has_provenance(conn: &rusqlite::Connection) -> Result<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('messages_archive', 'arch')
         WHERE name = 'provenance'",
        [],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

/// Whether the attached archive (`arch`) belongs to the live database.
/// Archived rows keep the ids they had in the database that wrote them, so
/// they may only be matched, swept or restored against that database: a
/// database recreated after a quarantine starts its ids again at 1. Both files
/// record one instance id. When either side has none (files from older
/// builds, or a database restored from an older backup), the pair is bound
/// only if every archived id is within the live id counter and no live message
/// reuses an archived id for different content. Call inside the write
/// transaction.
fn archive_matches_live(conn: &rusqlite::Connection) -> Result<bool> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS main.db_instance (id TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS arch.archive_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );",
    )
    .context("create archive binding tables")?;
    let live: Option<String> = conn
        .query_row("SELECT id FROM main.db_instance LIMIT 1", [], |r| r.get(0))
        .optional()?;
    let bound: Option<String> = conn
        .query_row(
            "SELECT value FROM arch.archive_meta WHERE key = 'db_instance'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if let (Some(a), Some(b)) = (&live, &bound) {
        return Ok(a == b);
    }
    let max_archived: i64 = conn.query_row(
        "SELECT COALESCE(MAX(id), 0) FROM arch.messages_archive",
        [],
        |r| r.get(0),
    )?;
    let live_counter: i64 = conn.query_row(
        "SELECT MAX(
            COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name = 'messages'), 0),
            COALESCE((SELECT MAX(id) FROM main.messages), 0))",
        [],
        |r| r.get(0),
    )?;
    // An archived id the live database reused for a different message means
    // the archive came from another database.
    let reused: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM arch.messages_archive a JOIN main.messages m ON m.id = a.id
            WHERE m.conversation_id <> a.conversation_id OR m.content <> a.content)",
        [],
        |r| r.get(0),
    )?;
    if max_archived > live_counter || reused {
        return Ok(false);
    }
    let id = match live.or(bound) {
        Some(id) => id,
        None => new_instance_id()?,
    };
    conn.execute("DELETE FROM main.db_instance", [])?;
    conn.execute("INSERT INTO main.db_instance (id) VALUES (?1)", params![id])?;
    conn.execute(
        "INSERT OR REPLACE INTO arch.archive_meta (key, value) VALUES ('db_instance', ?1)",
        params![id],
    )?;
    Ok(true)
}

fn new_instance_id() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::getrandom(&mut b).map_err(|e| anyhow::anyhow!("random id: {e}"))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn archive_mismatch_notice() {
    crate::diagnostics::warn_with(
        "maintenance",
        "the message archive belongs to a different database (for example one quarantined after damage); it was left untouched",
        serde_json::json!({}),
    );
}

/// Archive messages older than `archive_age_days` that belong to conversations
/// with NO activity inside `active_window_secs`. INSERT…SELECT into the archive
/// then DELETE the moved ids — all in ONE IMMEDIATE transaction (via
/// `with_write`) so the move is atomic. The FTS delete-triggers keep
/// `messages_fts` consistent automatically. Returns rows archived.
fn run_archive_phase(cfg: &MaintenanceConfig) -> PhaseResult {
    if !cfg.archive_messages {
        restore_all_archived();
        return PhaseResult {
            ran: false,
            skipped_reason: Some("archive_messages disabled".into()),
            rows: 0,
        };
    }
    let now = now_unix();
    let cutoff = now - cfg.archive_age_days.max(0) * 86_400;
    let active_floor = now - cfg.active_window_secs.max(0);

    let result: Result<i64> = (|| {
        let conn = get_db()?;
        let archive_str = archive_db_path()?.to_string_lossy().replace('\'', "''");
        // ATTACH must be OUTSIDE the transaction. We attach on this pooled
        // connection, then run the atomic move inside `with_write` on a
        // DIFFERENT pooled connection? No — with_write opens its own
        // connection, which won't see this ATTACH. So we do the whole move on
        // THIS connection, manually taking the write gate for the txn.
        conn.execute_batch(&format!("ATTACH DATABASE '{archive_str}' AS arch"))
            .context("attach archive db")?;
        let moved = (|| -> Result<i64> {
            ensure_archive_schema(&conn)?;
            // Serialize against all other writers for the duration of the move.
            history::with_write_lock(|| {
                conn.execute_batch("BEGIN IMMEDIATE")?;
                let inner = (|| -> Result<i64> {
                    if !archive_matches_live(&conn)? {
                        archive_mismatch_notice();
                        return Ok(0);
                    }
                    // Move older-than-cutoff messages whose conversation's
                    // NEWEST message is itself older than the active floor (no
                    // recent activity in the whole conversation).
                    // `m.run_id IS NULL` excludes agent per-iteration checkpoint
                    // "shadow" rows (migration v28): they carry a non-null
                    // run_id + tool_call_id/tool_name/turn_index, are hidden
                    // from the conversation view by the same `run_id IS NULL`
                    // filter in list_messages, and are NOT representable in
                    // messages_archive (which omits those columns). Archiving
                    // them would lose the durable checkpoint metadata AND make
                    // them visible again on restore (run_id comes back NULL),
                    // injecting raw tool-call turns into the transcript. Let
                    // checkpoint_run own their lifecycle instead.
                    conn.execute(
                        "INSERT INTO arch.messages_archive
                            (id, conversation_id, conversation_title, role, content,
                             created_at, model, images, archived_at, provenance)
                         SELECT m.id, m.conversation_id, c.title, m.role, m.content,
                                m.created_at, m.model, m.images, ?1, m.provenance
                         FROM messages m
                         JOIN conversations c ON c.id = m.conversation_id
                         WHERE m.created_at < ?2
                           AND m.run_id IS NULL
                           AND m.conversation_id IN (
                             SELECT conversation_id FROM messages
                             GROUP BY conversation_id
                             HAVING MAX(created_at) < ?3
                           )",
                        params![now, cutoff, active_floor],
                    )?;
                    // Delete exactly the ids we just archived (the FTS
                    // delete-trigger fires here, keeping messages_fts in sync).
                    // Scope the archive-membership subquery to THIS pass's rows
                    // via `archived_at = ?1` (= `now`) instead of `id IN (SELECT
                    // id FROM arch.messages_archive)`, which would re-scan the
                    // entire ever-growing archive every pass. This keeps the
                    // never-lose-history guarantee (we only delete rows confirmed
                    // present in the archive) while making the DELETE cost
                    // proportional to the batch, not total archived history. The
                    // `run_id IS NULL` guard mirrors the INSERT so shadow rows
                    // are never deleted from the live table.
                    let deleted = conn.execute(
                        "DELETE FROM messages
                         WHERE id IN (
                             SELECT id FROM arch.messages_archive WHERE archived_at = ?1
                           )
                           AND created_at < ?2
                           AND run_id IS NULL
                           AND conversation_id IN (
                             SELECT conversation_id FROM messages
                             GROUP BY conversation_id
                             HAVING MAX(created_at) < ?3
                           )",
                        params![now, cutoff, active_floor],
                    )?;
                    // Archived rows of conversations the user has deleted
                    // (left by older builds, or a purge that failed) go now.
                    // The archive is bound to this database (checked above),
                    // whose conversation ids are AUTOINCREMENT, never reused.
                    let orphans = conn.execute(
                        "DELETE FROM arch.messages_archive
                         WHERE conversation_id NOT IN (SELECT id FROM main.conversations)
                           AND EXISTS (SELECT 1 FROM main.conversations)",
                        [],
                    )?;
                    if orphans > 0 {
                        crate::diagnostics::info(
                            "maintenance",
                            &format!(
                                "removed {orphans} archived message(s) of deleted conversations"
                            ),
                        );
                    }
                    // M4: honor `hard_delete_archived`. Once opted in (default
                    // off — archive-not-delete stays the contract), prune rows
                    // that have lived in the archive past the retention window.
                    // Archive-only DELETE (the live rows were already moved this
                    // pass or earlier); uses idx_messages_archive_archived_at.
                    // Runs in the SAME BEGIN IMMEDIATE txn, so it's atomic with
                    // the move.
                    if cfg.hard_delete_archived {
                        let retention_floor = now - cfg.archive_retention_days.max(0) * 86_400;
                        let pruned = conn.execute(
                            "DELETE FROM arch.messages_archive WHERE archived_at < ?1",
                            params![retention_floor],
                        )?;
                        // L31: this is a DESTRUCTIVE, non-restorable delete — log
                        // the rowcount (every other phase reports its count) so it
                        // isn't silently discarded. Best-effort log inside the txn.
                        if pruned > 0 {
                            crate::diagnostics::info(
                                "maintenance",
                                &format!(
                                    "hard-deleted {pruned} archived message(s) past the {}-day retention window",
                                    cfg.archive_retention_days
                                ),
                            );
                        }
                    }
                    Ok(deleted as i64)
                })();
                match inner {
                    Ok(n) => {
                        conn.execute_batch("COMMIT")?;
                        Ok(n)
                    }
                    Err(e) => {
                        let _ = conn.execute_batch("ROLLBACK");
                        Err(e)
                    }
                }
            })
        })();
        // Detach regardless of the move outcome.
        let _ = conn.execute_batch("DETACH DATABASE arch");
        moved
    })();

    match result {
        Ok(n) => PhaseResult {
            ran: true,
            skipped_reason: None,
            rows: n,
        },
        Err(e) => {
            crate::diagnostics::warn_with(
                "maintenance",
                "archive phase failed — skipped (no data moved)",
                serde_json::json!({ "error": e.to_string() }),
            );
            PhaseResult {
                ran: false,
                skipped_reason: Some(e.to_string()),
                rows: 0,
            }
        }
    }
}

/* ── Phase 3: reclaim ── */

fn run_reclaim_phase() -> PhaseResult {
    let result: Result<()> = (|| {
        // ANALYZE refreshes the planner stats after the trims/archive churned
        // row counts. FTS 'optimize' merges the index b-trees. Then the WAL is
        // copied back into the main DB and emptied, taking the text the trims
        // and archive moves deleted with it; that waits only briefly for
        // readers and retries in the background, so app writes never stall.
        let conn = get_db()?;
        // ANALYZE writes the sqlite_stat tables, so it is a writer and MUST
        // hold the single-writer gate (WS3) — otherwise it opens its own
        // autocommit txn that can collide with a concurrent IMMEDIATE writer
        // and block up to busy_timeout (5s) / fail SQLITE_BUSY.
        let _ = history::with_write_lock(|| {
            conn.execute_batch("ANALYZE;").context("analyze")?;
            Ok(())
        });
        // FTS optimize is a write — route through the gate.
        let _ = history::with_write(|tx| {
            tx.execute_batch("INSERT INTO messages_fts(messages_fts) VALUES ('optimize');")?;
            Ok(())
        });
        drop(conn);
        history::empty_wal_after_delete();
        Ok(())
    })();
    match result {
        Ok(()) => PhaseResult {
            ran: true,
            skipped_reason: None,
            rows: 0,
        },
        Err(e) => {
            crate::diagnostics::warn_with(
                "maintenance",
                "reclaim phase failed — skipped",
                serde_json::json!({ "error": e.to_string() }),
            );
            PhaseResult {
                ran: false,
                skipped_reason: Some(e.to_string()),
                rows: 0,
            }
        }
    }
}

/* ── Phase 4: auto-refresh stale RAG corpora ── */

/// Outcome of a stale-corpus refresh sweep, for diagnostics + a future UI.
#[derive(Debug, Clone, Default, Serialize)]
pub struct RefreshReport {
    /// Corpora whose source folder had drifted and were re-ingested.
    pub refreshed: usize,
    /// Corpora checked total.
    pub checked: usize,
    /// Chunks re-created across all refreshed corpora.
    pub chunks: usize,
    /// Corpora left alone because their folder is no longer the one recorded
    /// or is outside the workspace now.
    pub skipped: usize,
}

/// Re-ingest every corpus whose source folder has drifted since its last
/// ingest (W2-RAG, 2026-06-15). Cheap by construction: `corpus_stale` is a
/// stat-only diff, and the re-ingest itself takes the copy-forward fast path
/// for every UNCHANGED file (no re-read/re-chunk/re-embed), so the cost is
/// proportional to what actually changed, not corpus size. Embedding is local
/// (hashed or the user's own Ollama), so this spends no metered API credits.
/// Fully fail-open: a failure on one corpus is logged and the sweep continues.
///
/// This is a `pub fn` so it can back BOTH a scheduled sweep (wired below) and a
/// manual "Refresh stale" action from the RAG panel once a Tauri command is
/// added for it (see the file-tail note — that command + the UI button live in
/// files outside this module's ownership).
pub fn refresh_stale_corpora() -> RefreshReport {
    let mut report = RefreshReport::default();
    let corpora = match crate::rag::list_corpora() {
        Ok(c) => c,
        Err(e) => {
            crate::diagnostics::warn_with(
                "maintenance",
                "stale-refresh: list_corpora failed — skipped",
                serde_json::json!({ "error": e.to_string() }),
            );
            return report;
        }
    };
    for c in &corpora {
        report.checked += 1;
        // A corpus whose filter was never recorded could be widened to the
        // whole folder by a refresh; it waits for the user to re-ingest.
        if !c.filter_known {
            continue;
        }
        // A folder that is gone has nothing to refresh; one that is now a link,
        // or outside the workspace, is never read without the user.
        let root = std::path::Path::new(&c.root_path);
        if std::fs::symlink_metadata(root).is_err() {
            continue;
        }
        if let Err(e) = crate::rag::checked_root(root, crate::rag::RootRule::Stored) {
            report.skipped += 1;
            crate::diagnostics::warn_with(
                "maintenance",
                "stale-refresh: corpus folder failed its checks — corpus skipped",
                serde_json::json!({ "corpus": c.name, "error": e.to_string() }),
            );
            continue;
        }
        let stale = match crate::rag::corpus_stale(&c.name) {
            Ok(s) => s,
            Err(e) => {
                crate::diagnostics::warn_with(
                    "maintenance",
                    "stale-refresh: staleness check failed — corpus skipped",
                    serde_json::json!({ "corpus": c.name, "error": e.to_string() }),
                );
                continue;
            }
        };
        if !stale {
            continue;
        }
        match crate::rag::refresh_corpus(crate::rag::IngestOpts {
            name: c.name.clone(),
            root: c.root_path.clone(),
            glob: c.glob.clone(),
        }) {
            Ok(rep) => {
                report.refreshed += 1;
                report.chunks += rep.chunks_created;
                crate::diagnostics::info(
                    "maintenance",
                    &format!(
                        "stale-refresh: re-ingested '{}' ({} chunks)",
                        c.name, rep.chunks_created
                    ),
                );
            }
            Err(e) => {
                crate::diagnostics::warn_with(
                    "maintenance",
                    "stale-refresh: re-ingest failed — corpus skipped",
                    serde_json::json!({ "corpus": c.name, "error": e.to_string() }),
                );
            }
        }
    }
    report
}

/* ── Orchestration ── */

/// Run a maintenance pass under `cfg`. Each phase is fail-open. The VACUUM
/// trigger additionally runs a full `VACUUM` at the end (the only path that
/// does so).
pub fn run_maintenance(cfg: &MaintenanceConfig, trigger: Trigger) -> MaintenanceReport {
    run_pass(cfg, trigger, true)
}

/// [`run_maintenance`]; `archive_due` false leaves out moving messages out,
/// which the scheduler does at most once a day.
fn run_pass(cfg: &MaintenanceConfig, trigger: Trigger, archive_due: bool) -> MaintenanceReport {
    let started_at = now_unix();
    let t0 = std::time::Instant::now();
    let bytes_before = live_bytes();

    // The safe phases only run when enabled (the VACUUM trigger still vacuums
    // regardless, since the user explicitly asked).
    let (caps, archive, reclaim) = if cfg.enabled || trigger == Trigger::Vacuum {
        let caps = run_caps_phase();
        let archive = if archive_due || !cfg.archive_messages {
            run_archive_phase(cfg)
        } else {
            PhaseResult {
                ran: false,
                skipped_reason: Some("messages were archived within the last day".into()),
                rows: 0,
            }
        };
        let reclaim = run_reclaim_phase();
        (caps, archive, reclaim)
    } else {
        let skip = || PhaseResult {
            ran: false,
            skipped_reason: Some("maintenance disabled".into()),
            rows: 0,
        };
        (skip(), skip(), skip())
    };

    let vacuumed = if trigger == Trigger::Vacuum {
        run_vacuum()
    } else {
        false
    };

    let bytes_after = live_bytes();
    let report = MaintenanceReport {
        trigger,
        started_at,
        duration_ms: t0.elapsed().as_millis(),
        bytes_before,
        bytes_after,
        caps,
        archive,
        reclaim,
        vacuumed,
    };
    crate::diagnostics::info(
        "maintenance",
        &format!(
            "pass complete ({:?}): archived {} / trimmed {} / {} -> {} bytes{}",
            report.trigger,
            report.archive.rows,
            report.caps.rows,
            report.bytes_before,
            report.bytes_after,
            if report.vacuumed { " (VACUUMed)" } else { "" }
        ),
    );
    report
}

/// Full `VACUUM` — rewrites the whole DB to reclaim freed pages and defragment.
/// Takes a global lock for the duration; NEVER called by the scheduler, only by
/// the explicit `db_maintenance_vacuum` command. Best-effort (fail-open).
fn run_vacuum() -> bool {
    let result: Result<()> = (|| {
        let conn = get_db()?;
        // VACUUM cannot run inside a transaction. Take the write gate so no
        // other writer is mid-transaction, then VACUUM on this connection.
        history::with_write_lock(|| {
            conn.execute_batch("VACUUM;").context("vacuum")?;
            Ok(())
        })
    })();
    match result {
        Ok(()) => true,
        Err(e) => {
            crate::diagnostics::warn_with(
                "maintenance",
                "VACUUM failed — skipped",
                serde_json::json!({ "error": e.to_string() }),
            );
            false
        }
    }
}

/* ── Scheduler ── */

/// How often the scheduler wakes to consider a maintenance pass. The actual
/// cadence is governed by `idle_interval_hours` (a wake that's too soon since
/// the last pass is a no-op), so this only needs to be fine enough to honour a
/// freshly-lowered interval without re-reading settings constantly.
const WAKE_INTERVAL_SECS: u64 = 30 * 60; // 30 min

/// Archival evaluation cadence: the archive phase is the expensive one, so even
/// when a pass runs we only let it archive at most once per day.
const ARCHIVE_EVAL_SECS: i64 = 86_400;

/// A light maintenance pass kicked off shortly after boot, off the first-paint
/// path via `spawn_blocking`. Caps + reclaim only catch up after a long-running
/// session; the archive phase is gated to once/day inside the run so a boot
/// pass right after a recent one won't re-archive.
pub fn light_boot_pass() {
    tauri::async_runtime::spawn_blocking(|| {
        let cfg = crate::settings::load_plain()
            .maintenance
            .unwrap_or_default();
        if !cfg.enabled {
            return;
        }
        let _ = run_maintenance(&cfg, Trigger::Boot);
    });
}

/// Start the app-lifetime maintenance scheduler. Modeled on
/// `workflows::start_scheduler`: a tokio task that `select!`s the shared
/// shutdown `Notify` against a sleep, so it exits promptly on app exit. Each
/// wake re-reads the policy (so a settings change takes effect without a
/// restart), then runs a pass if `idle_interval_hours` has elapsed since the
/// last one. The archive phase is additionally gated to `ARCHIVE_EVAL_SECS`.
pub fn start_maintenance_scheduler(
    _app: tauri::AppHandle,
    shutdown: std::sync::Arc<tokio::sync::Notify>,
) {
    tauri::async_runtime::spawn(async move {
        let mut last_pass_at: i64 = 0;
        let mut last_archive_at: i64 = 0;
        let mut last_refresh_at: i64 = 0;
        loop {
            if crate::is_shutting_down() {
                break;
            }
            tokio::select! {
                _ = shutdown.notified() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(WAKE_INTERVAL_SECS)) => {}
            }
            if crate::is_shutting_down() {
                break;
            }
            // Re-read policy each wake so settings edits take effect live.
            let cfg = crate::settings::load_plain()
                .maintenance
                .unwrap_or_default();
            if !cfg.enabled {
                continue;
            }
            let now = now_unix();
            let interval_secs = (cfg.idle_interval_hours.max(1) as i64) * 3600;
            if now - last_pass_at < interval_secs {
                continue;
            }
            // Gate the (expensive) archive phase to once per day even though the
            // safe phases may run more often. Decide eligibility WITHOUT
            // mutating last_archive_at up front — that timestamp only advances
            // after the pass actually archives (below), so a failed/fail-open
            // pass doesn't suppress archiving for the next 24h.
            let archive_due = now - last_archive_at >= ARCHIVE_EVAL_SECS;
            // Run off the async runtime's worker via spawn_blocking — the pass
            // does synchronous SQLite I/O.
            let report = tauri::async_runtime::spawn_blocking(move || {
                run_pass(&cfg, Trigger::Scheduled, archive_due)
            })
            .await;
            if let Ok(r) = &report {
                last_pass_at = now;
                // Only advance the archive gate when the archive phase actually
                // ran (not skipped/failed-open), so archiving isn't suppressed
                // for ~24h by a pass that moved zero rows.
                if r.archive.ran {
                    last_archive_at = now;
                }
            }
            // Auto-refresh stale RAG corpora, gated to once per day like the
            // archive phase: re-walking every corpus root + re-embedding changed
            // files is the heavy part, so a wake more frequent than the interval
            // shouldn't keep re-scanning. Runs after the DB pass, off the worker
            // via spawn_blocking (corpus_stale stats the filesystem, ingest does
            // synchronous I/O). Fully fail-open inside refresh_stale_corpora.
            if now - last_refresh_at >= ARCHIVE_EVAL_SECS {
                let refresh = tauri::async_runtime::spawn_blocking(refresh_stale_corpora).await;
                if let Ok(r) = refresh {
                    // Advance the gate whenever the sweep ran to completion, even
                    // if nothing was stale — a clean scan still satisfies the
                    // daily cadence; failures inside are logged + counted as a
                    // no-op so they don't suppress the next day's sweep harder
                    // than a successful empty one.
                    last_refresh_at = now;
                    if r.refreshed > 0 {
                        crate::diagnostics::info(
                            "maintenance",
                            &format!(
                                "stale-refresh: {} of {} corpora re-ingested ({} chunks)",
                                r.refreshed, r.checked, r.chunks
                            ),
                        );
                    }
                }
            }
        }
    });
}

/* ── Deletion: archived copies follow their conversation ── */

/// Remove the archived messages of `conversation_id` (called when the user
/// deletes the conversation). Returns rows removed; a missing archive is 0.
pub fn purge_archived(conversation_id: i64) -> Result<usize> {
    let out = with_archive(|conn| {
        conn.execute(
            "DELETE FROM arch.messages_archive WHERE conversation_id = ?1",
            params![conversation_id],
        )
        .map_err(Into::into)
    });
    // Another database's archive holds nothing of this conversation.
    match out {
        Err(e) if e.to_string() == ARCHIVE_MISMATCH => Ok(0),
        other => other,
    }
}

/// Error returned when the archive was written by a different database.
const ARCHIVE_MISMATCH: &str =
    "the message archive belongs to a different database and was left untouched";

/// Run `f` inside one write-gated IMMEDIATE transaction on a pooled connection
/// with the archive attached as `arch`. No-op (0) when the archive file or its
/// table does not exist; an error, with nothing changed, when the archive
/// belongs to a different database.
fn with_archive(f: impl FnOnce(&rusqlite::Connection) -> Result<usize>) -> Result<usize> {
    with_archive_attached(|conn| bound_transaction(conn, f))
}

/// Run `f` as the single writer on a pooled connection with the archive
/// attached as `arch`. No-op (0) when the archive or its table does not exist.
fn with_archive_attached(f: impl FnOnce(&rusqlite::Connection) -> Result<usize>) -> Result<usize> {
    let archive = archive_db_path()?;
    if !archive.exists() {
        return Ok(0);
    }
    let conn = get_db()?;
    attach_archive_scope(&conn, |conn| {
        if !has_archive_table(conn)? {
            return Ok(0);
        }
        history::with_write_lock(|| f(conn))
    })
}

fn has_archive_table(conn: &rusqlite::Connection) -> Result<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM arch.sqlite_master \
         WHERE type='table' AND name='messages_archive'",
        [],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

/// `f` in one IMMEDIATE transaction, after checking that the attached archive
/// belongs to this database.
fn bound_transaction(
    conn: &rusqlite::Connection,
    f: impl FnOnce(&rusqlite::Connection) -> Result<usize>,
) -> Result<usize> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let bound = archive_matches_live(conn).and_then(|ok| {
        if ok {
            Ok(())
        } else {
            archive_mismatch_notice();
            Err(anyhow::anyhow!(ARCHIVE_MISMATCH))
        }
    });
    match bound.and_then(|()| f(conn)) {
        Ok(n) => {
            conn.execute_batch("COMMIT")?;
            Ok(n)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/* ── Recovery: restore archived messages ── */

/// Copy the archived messages (of `only`, or of every conversation that still
/// exists) into `main.messages` under their original ids.
fn copy_from_archive(
    conn: &rusqlite::Connection,
    only: Option<i64>,
    provenance: bool,
) -> Result<usize> {
    let column = if provenance { "provenance" } else { "NULL" };
    // The FTS insert-trigger reindexes each restored row.
    conn.execute(
        &format!(
            "INSERT OR IGNORE INTO main.messages
                (id, conversation_id, role, content, created_at, model, images, provenance)
             SELECT id, conversation_id, role, content, created_at, model, images, {column}
             FROM arch.messages_archive
             WHERE (?1 IS NULL OR conversation_id = ?1)
               AND conversation_id IN (SELECT id FROM main.conversations)"
        ),
        params![only],
    )
    .map_err(Into::into)
}

/// Move archived messages back: copy them and commit, then delete from the
/// archive only the rows now present in the database, so an interruption can
/// leave a message in both places but never in neither.
fn restore(only: Option<i64>) -> Result<usize> {
    with_archive_attached(|conn| {
        // The copy must be on disk before the archive forgets the rows.
        let sync: i64 = conn.query_row("PRAGMA main.synchronous", [], |r| r.get(0))?;
        conn.execute_batch("PRAGMA main.synchronous = FULL")?;
        let copied = bound_transaction(conn, |conn| {
            ensure_archive_schema(conn)?;
            if let Some(id) = only {
                // Archives written by older builds can still hold messages of
                // a conversation deleted later (the archive snapshots the
                // title for this case). Recreate a stub from that title, or
                // there is nowhere to put them (review M5). A no-op when the
                // conversation exists or nothing is archived.
                conn.execute(
                    "INSERT OR IGNORE INTO conversations (id, title, created_at)
                     SELECT ?1,
                            COALESCE(MIN(conversation_title), 'Restored conversation'),
                            COALESCE(MIN(created_at), strftime('%s','now'))
                     FROM arch.messages_archive
                     WHERE conversation_id = ?1
                     HAVING COUNT(*) > 0",
                    params![id],
                )?;
            }
            copy_from_archive(conn, only, true)
        });
        let _ = conn.execute_batch(&format!("PRAGMA main.synchronous = {sync}"));
        let copied = copied?;
        bound_transaction(conn, |conn| {
            conn.execute(
                "DELETE FROM arch.messages_archive
                 WHERE (?1 IS NULL OR conversation_id = ?1)
                   AND EXISTS (
                     SELECT 1 FROM main.messages m
                     WHERE m.id = messages_archive.id
                       AND m.conversation_id = messages_archive.conversation_id
                       AND m.content = messages_archive.content)",
                params![only],
            )?;
            // Archived messages of conversations the user deleted are not
            // brought back; they go.
            conn.execute(
                "DELETE FROM arch.messages_archive
                 WHERE ?1 IS NULL
                   AND conversation_id NOT IN (SELECT id FROM main.conversations)
                   AND EXISTS (SELECT 1 FROM main.conversations)",
                params![only],
            )?;
            Ok(0)
        })?;
        Ok(copied)
    })
}

/// Restore every archived message for `conversation_id` back into the live
/// `messages` table, then delete them from the archive. Returns the number of
/// messages restored.
pub fn restore_archived(conversation_id: i64) -> Result<usize> {
    restore(Some(conversation_id))
}

/// Put every message that was moved out back into its chat.
fn restore_all_archived() {
    match restore(None) {
        Ok(0) => {}
        Ok(n) => crate::diagnostics::info(
            "maintenance",
            &format!("put {n} archived message(s) back into their chats"),
        ),
        // Another database's archive holds nothing of these chats.
        Err(e) if e.to_string() == ARCHIVE_MISMATCH => {}
        Err(e) => crate::diagnostics::warn_with(
            "maintenance",
            "could not put archived messages back — they stay in the archive",
            serde_json::json!({ "error": e.to_string() }),
        ),
    }
}

/* ── Reading the archive for backup and export ── */

const ARCHIVE_UNREADABLE: &str = "the message archive (db.archive.sqlite) could not be read, \
     so the messages in it would be left out";

/// Run `f` with the archive attached to `conn` as `arch`, told whether it
/// holds messages of this database. Nothing is changed. Call as the single
/// writer, so no message moves between the database and the archive meanwhile.
pub(crate) fn with_readable_archive<T>(
    conn: &rusqlite::Connection,
    f: impl FnOnce(bool) -> Result<T>,
) -> Result<T> {
    if !archive_db_path()?.exists() {
        return f(false);
    }
    attach_archive_scope(conn, |conn| {
        let readable = (|| -> Result<bool> {
            if !has_archive_table(conn)? {
                return Ok(false);
            }
            // The check records the binding; rolled back to change nothing.
            conn.execute_batch("BEGIN IMMEDIATE")?;
            let ok = archive_matches_live(conn);
            conn.execute_batch("ROLLBACK")?;
            let ok = ok?;
            if !ok {
                archive_mismatch_notice();
            }
            Ok(ok)
        })()
        .context(ARCHIVE_UNREADABLE)?;
        f(readable)
    })
}

/// Copy the messages still in the archive into `conn`, a backup copy of the
/// live database. The archive is only read.
pub(crate) fn merge_archived_into(conn: &rusqlite::Connection) -> Result<usize> {
    with_readable_archive(conn, |holds| {
        if !holds {
            return Ok(0);
        }
        copy_from_archive(conn, None, archive_has_provenance(conn)?).context(ARCHIVE_UNREADABLE)
    })
}

/* ── Tests ── */

#[cfg(test)]
mod tests {
    use super::*;

    /// Serialize the maintenance tests. They run archive/restore/trim phases
    /// against the PROCESS-GLOBAL live DB (a singleton pool — there is no clean
    /// per-test DB to swap in), so two of them running on different test threads
    /// race on the shared `messages`/archive tables (intermittent failures under
    /// `cargo test --no-default-features`). Every test in this module takes this
    /// lock first, which makes the suite deterministic without weakening any
    /// assertion. Poison is recovered (a panicking test must not wedge the rest).
    fn maint_test_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Open `main` with the archive at `arch` attached, both with real schemas.
    fn binding_pair(dir: &std::path::Path, main: &str) -> rusqlite::Connection {
        let c = rusqlite::Connection::open(dir.join(main)).unwrap();
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversations (
                id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
             CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id INTEGER, content TEXT);",
        )
        .unwrap();
        let a = dir
            .join("arch.sqlite")
            .to_string_lossy()
            .replace('\'', "''");
        c.execute_batch(&format!("ATTACH DATABASE '{a}' AS arch"))
            .unwrap();
        ensure_archive_schema(&c).unwrap();
        c
    }

    fn add_live(c: &rusqlite::Connection, n: i64, tag: &str) {
        for i in 0..n {
            c.execute(
                "INSERT INTO messages (conversation_id, content) VALUES (1, ?1)",
                params![format!("{tag}{i}")],
            )
            .unwrap();
        }
    }

    /// The archive is used only with the database that wrote it: a database
    /// recreated in its place (ids starting again at 1) never matches it, even
    /// after it has grown past the archived ids.
    #[test]
    fn archive_binds_to_the_database_that_wrote_it() {
        let dir = tempfile::tempdir().unwrap();
        let orig = binding_pair(dir.path(), "orig.sqlite");
        add_live(&orig, 20, "old");
        // Archive (ids 1..=5 leave the live table).
        orig.execute_batch(
            "INSERT INTO arch.messages_archive
                (id, conversation_id, role, content, created_at, archived_at)
             SELECT id, conversation_id, 'user', content, 1, 1 FROM messages WHERE id <= 5;
             DELETE FROM messages WHERE id <= 5;",
        )
        .unwrap();
        assert!(
            archive_matches_live(&orig).unwrap(),
            "writer claims its archive"
        );
        assert!(archive_matches_live(&orig).unwrap());
        drop(orig);

        let fresh = binding_pair(dir.path(), "fresh.sqlite");
        assert!(!archive_matches_live(&fresh).unwrap());
        add_live(&fresh, 30, "new");
        assert!(
            !archive_matches_live(&fresh).unwrap(),
            "reused ids with other content must not match"
        );
    }

    /// Files from older builds (no recorded instance) are still claimed by
    /// their own database.
    #[test]
    fn unbound_archive_is_claimed_by_its_own_database() {
        let dir = tempfile::tempdir().unwrap();
        let c = binding_pair(dir.path(), "db.sqlite");
        assert!(
            archive_matches_live(&c).unwrap(),
            "an empty archive is claimed"
        );
        c.execute_batch("DELETE FROM arch.archive_meta; DROP TABLE main.db_instance;")
            .unwrap();
        add_live(&c, 10, "m");
        c.execute_batch(
            "INSERT INTO arch.messages_archive
                (id, conversation_id, role, content, created_at, archived_at)
             SELECT id, conversation_id, 'user', content, 1, 1 FROM messages WHERE id <= 3;
             DELETE FROM messages WHERE id <= 3;",
        )
        .unwrap();
        assert!(archive_matches_live(&c).unwrap());
    }

    /// archive-not-delete + restore round-trip against the real pool: an old
    /// message in a quiet conversation is archived (gone from `messages`,
    /// present in the archive), and `restore_archived` brings it back with its
    /// original id. A FRESH (recently-active) conversation is never touched.
    #[test]
    fn archive_then_restore_round_trip_and_active_window_exclusion() {
        let _guard = maint_test_lock();
        let now = now_unix();
        // Quiet conversation: a very old message, no recent activity.
        let quiet = history::create_conversation(
            &format!("__test_maint_quiet_{}", std::process::id()),
            None,
        )
        .unwrap();
        let old_msg = history::add_message(quiet, "user", "ancient history", None, None).unwrap();
        // Backdate both the message and (implicitly) the conversation's newest
        // activity to two years ago.
        {
            let two_years_ago = now - 2 * 365 * 86_400;
            history::with_write(|tx| {
                tx.execute(
                    "UPDATE messages SET created_at = ?1 WHERE id = ?2",
                    params![two_years_ago, old_msg],
                )?;
                Ok(())
            })
            .unwrap();
        }
        // Active conversation: a brand-new message — must be excluded.
        let active = history::create_conversation(
            &format!("__test_maint_active_{}", std::process::id()),
            None,
        )
        .unwrap();
        let fresh_msg =
            history::add_message(active, "user", "happening right now", None, None).unwrap();

        let cfg = MaintenanceConfig {
            enabled: true,
            archive_messages: true,
            archive_age_days: 365,
            active_window_secs: 86_400,
            hard_delete_archived: false,
            archive_retention_days: 365,
            auto_vacuum: false,
            idle_interval_hours: 6,
        };
        let phase = run_archive_phase(&cfg);
        assert!(phase.ran, "archive phase should run: {phase:?}");
        // Assert OUR message specifically moved (robust against a concurrent
        // maintenance test archiving 0 of its own rows in the same shared DB) —
        // phase.rows is a global count and is racy under parallel test threads.
        let archived_here: i64 = {
            let conn = get_db().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE id = ?1",
                params![old_msg],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(
            archived_here, 0,
            "the old message must have been archived (moved out of messages)"
        );

        let present = |id: i64| -> i64 {
            let conn = get_db().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(present(old_msg), 0, "old message archived out of live DB");
        assert_eq!(present(fresh_msg), 1, "active conversation untouched");

        // Restore brings the archived message back with its original id.
        let restored = restore_archived(quiet).unwrap();
        assert!(restored >= 1, "at least one message restored");
        assert_eq!(present(old_msg), 1, "restored message is back in live DB");

        // Cleanup.
        history::delete_conversation(quiet).unwrap();
        history::delete_conversation(active).unwrap();
    }

    fn archiving(on: bool) -> MaintenanceConfig {
        MaintenanceConfig {
            archive_messages: on,
            ..MaintenanceConfig::default()
        }
    }

    /// A chat whose one message, with a provenance record, is two years old.
    fn aged_chat(label: &str) -> (i64, i64) {
        let conv = history::create_conversation(
            &format!("__test_maint_{label}_{}", std::process::id()),
            None,
        )
        .unwrap();
        let msg = history::add_message(conv, "user", "aged and pasted", None, None).unwrap();
        history::with_write(|tx| {
            tx.execute(
                "UPDATE messages SET created_at = ?1, provenance = '{\"allOutside\":true}'
                 WHERE id = ?2",
                params![now_unix() - 2 * 365 * 86_400, msg],
            )?;
            Ok(())
        })
        .unwrap();
        (conv, msg)
    }

    fn live_provenance(msg: i64) -> Option<String> {
        get_db()
            .unwrap()
            .query_row(
                "SELECT provenance FROM messages WHERE id = ?1",
                params![msg],
                |r| r.get(0),
            )
            .optional()
            .unwrap()
    }

    fn archived_rows(conv: i64) -> i64 {
        let conn = get_db().unwrap();
        attach_archive_scope(&conn, |c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM arch.messages_archive WHERE conversation_id = ?1",
                params![conv],
                |r| r.get(0),
            )?)
        })
        .unwrap()
    }

    #[test]
    fn with_archiving_off_a_pass_puts_moved_messages_back_once() {
        let _guard = maint_test_lock();
        let (conv, msg) = aged_chat("back");
        assert!(run_archive_phase(&archiving(true)).ran);
        assert_eq!(live_provenance(msg), None, "moved out");
        assert_eq!(archived_rows(conv), 1);

        assert!(!run_archive_phase(&archiving(false)).ran);
        assert_eq!(
            live_provenance(msg).as_deref(),
            Some("{\"allOutside\":true}"),
            "back, with its provenance"
        );
        assert_eq!(archived_rows(conv), 0);

        assert_eq!(restore(None).unwrap(), 0, "a second pass has nothing to do");
        run_archive_phase(&archiving(false));
        let count: i64 = get_db()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
                params![conv],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        history::delete_conversation(conv).unwrap();
    }

    #[test]
    fn a_message_left_in_both_places_is_kept_once() {
        let _guard = maint_test_lock();
        let (conv, msg) = aged_chat("both");
        assert!(run_archive_phase(&archiving(true)).ran);
        // As after an interruption between the copy and the delete.
        with_archive(|c| copy_from_archive(c, Some(conv), true)).unwrap();
        assert_eq!(archived_rows(conv), 1);
        run_archive_phase(&archiving(false));
        assert_eq!(archived_rows(conv), 0);
        assert!(live_provenance(msg).is_some());
        history::delete_conversation(conv).unwrap();
    }

    #[test]
    fn a_scheduled_pass_that_is_not_due_moves_nothing_either_way() {
        let _guard = maint_test_lock();
        let (conv, msg) = aged_chat("gate");
        let report = run_pass(&archiving(true), Trigger::Scheduled, false);
        assert!(!report.archive.ran);
        assert!(live_provenance(msg).is_some());
        history::delete_conversation(conv).unwrap();
    }

    #[test]
    fn backup_and_export_include_archived_messages() {
        let _guard = maint_test_lock();
        let (conv, msg) = aged_chat("copies");
        assert!(run_archive_phase(&archiving(true)).ran);
        let dir = tempfile::tempdir().unwrap();

        let backup = dir.path().join("backup.sqlite");
        crate::data_backup::backup_database(&backup).unwrap();
        let copy = rusqlite::Connection::open(&backup).unwrap();
        let text: String = copy
            .query_row(
                "SELECT content FROM messages WHERE id = ?1",
                params![msg],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(text, "aged and pasted");

        let export = dir.path().join("export.json");
        crate::data_backup::export_data(&export).unwrap();
        let doc =
            crate::data_backup::parse_export(&std::fs::read_to_string(&export).unwrap()).unwrap();
        let chat = doc.conversations.iter().find(|c| c.id == conv).unwrap();
        assert_eq!(chat.messages.len(), 1);
        assert_eq!(chat.messages[0].content, "aged and pasted");

        // Neither moved anything.
        assert_eq!(archived_rows(conv), 1);
        assert_eq!(live_provenance(msg), None);
        history::delete_conversation(conv).unwrap();
    }

    /// Deleting a conversation removes its archived copy and its
    /// conversation-scoped memories; other conversations' data is untouched.
    #[test]
    fn deleting_a_conversation_removes_archive_and_scoped_memories() {
        let _guard = maint_test_lock();
        let now = now_unix();
        let doomed = history::create_conversation(
            &format!("__test_maint_doomed_{}", std::process::id()),
            None,
        )
        .unwrap();
        let keep = history::create_conversation(
            &format!("__test_maint_keep_{}", std::process::id()),
            None,
        )
        .unwrap();
        for c in [doomed, keep] {
            let m = history::add_message(c, "user", "aged text", None, None).unwrap();
            history::with_write(|tx| {
                tx.execute(
                    "UPDATE messages SET created_at = ?1 WHERE id = ?2",
                    params![now - 2 * 365 * 86_400, m],
                )?;
                Ok(())
            })
            .unwrap();
        }
        let scoped = crate::memory::add_memory(
            "pinned in doomed chat",
            Some(doomed),
            None,
            "",
            None,
            "active",
            "conversation",
            None,
        )
        .unwrap();
        let global = crate::memory::add_memory(
            "global from doomed chat",
            Some(doomed),
            None,
            "",
            None,
            "active",
            "global",
            None,
        )
        .unwrap();
        let cfg = MaintenanceConfig {
            enabled: true,
            archive_messages: true,
            archive_age_days: 365,
            active_window_secs: 86_400,
            hard_delete_archived: false,
            archive_retention_days: 365,
            auto_vacuum: false,
            idle_interval_hours: 6,
        };
        assert!(run_archive_phase(&cfg).ran);
        let archived = |c: i64| -> i64 {
            let conn = get_db().unwrap();
            let a = archive_db_path()
                .unwrap()
                .to_string_lossy()
                .replace('\'', "''");
            conn.execute_batch(&format!("ATTACH DATABASE '{a}' AS arch"))
                .unwrap();
            let n = conn
                .query_row(
                    "SELECT COUNT(*) FROM arch.messages_archive WHERE conversation_id = ?1",
                    params![c],
                    |r| r.get(0),
                )
                .unwrap();
            conn.execute_batch("DETACH DATABASE arch").unwrap();
            n
        };
        assert!(archived(doomed) >= 1 && archived(keep) >= 1);
        history::delete_conversation(doomed).unwrap();
        assert_eq!(
            archived(doomed),
            0,
            "archived copy must go with the conversation"
        );
        assert!(archived(keep) >= 1, "other archives untouched");
        let exists = |id: i64| -> i64 {
            get_db()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM memories WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap()
        };
        assert_eq!(exists(scoped), 0, "conversation-scoped memory deleted");
        assert_eq!(exists(global), 1, "global memory kept");
        let _ = crate::memory::delete_memory(global);
        let _ = restore_archived(keep);
        history::delete_conversation(keep).unwrap();
    }

    /// Agent checkpoint "shadow" rows (non-null run_id, migration v28) are
    /// NEVER archived: archiving them would lose their run_id/turn_index/tool_*
    /// metadata and make them visible again on restore. An aged shadow row in an
    /// otherwise-quiet conversation must stay in `messages` after a pass.
    #[test]
    fn archive_skips_agent_checkpoint_shadow_rows() {
        let _guard = maint_test_lock();
        let now = now_unix();
        let conv = history::create_conversation(
            &format!("__test_maint_shadow_{}", std::process::id()),
            None,
        )
        .unwrap();
        // A normal old message (should archive) + an old checkpoint shadow row
        // (must NOT archive).
        let normal = history::add_message(conv, "user", "old chatter", None, None).unwrap();
        let run_id = format!("__test_run_{}", std::process::id());
        history::checkpoint_run(
            &run_id,
            conv,
            &[history::CheckpointTurn {
                turn_index: 0,
                role: "assistant".into(),
                content: "internal checkpoint".into(),
                tool_call_id: Some("tc-1".into()),
                tool_name: Some("read_file".into()),
                model: None,
            }],
        )
        .unwrap();
        // Backdate every row in the conversation past the cutoff so the whole
        // conversation is "quiet" and eligible by age.
        let two_years_ago = now - 2 * 365 * 86_400;
        history::with_write(|tx| {
            tx.execute(
                "UPDATE messages SET created_at = ?1 WHERE conversation_id = ?2",
                params![two_years_ago, conv],
            )?;
            Ok(())
        })
        .unwrap();

        let cfg = MaintenanceConfig {
            enabled: true,
            archive_messages: true,
            archive_age_days: 365,
            active_window_secs: 86_400,
            hard_delete_archived: false,
            archive_retention_days: 365,
            auto_vacuum: false,
            idle_interval_hours: 6,
        };
        let phase = run_archive_phase(&cfg);
        assert!(phase.ran, "archive phase should run: {phase:?}");

        let present = |id: i64| -> i64 {
            let conn = get_db().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        let shadow_count = || -> i64 {
            let conn = get_db().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1 AND run_id IS NOT NULL",
                params![conv],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(present(normal), 0, "normal old message archived out");
        assert_eq!(
            shadow_count(),
            1,
            "checkpoint shadow row must remain in the live DB, not archived"
        );

        // Cleanup.
        history::delete_conversation(conv).unwrap();
    }

    /// The caps trim keeps the newest `cap` rows and is a no-op below the cap.
    /// Exercises `trim_table` against the real `agent_audit` via a tiny cap.
    #[test]
    fn trim_table_keeps_newest_and_is_noop_below_cap() {
        let _guard = maint_test_lock();
        // Seed a marker set of rows we can identify + clean up.
        let tag = format!("__test_trim_{}", std::process::id());
        let seed = |n: usize| {
            for i in 0..n {
                history::with_write(|tx| {
                    tx.execute(
                        "INSERT INTO agent_audit
                            (ts, conversation_id, tool_name, args_json, result_hash,
                             result_size, duration_ms, approval, outcome)
                         VALUES (1, ?1, ?2, '{}', 'h', 0, 1, 'auto', 'ok')",
                        params![tag, format!("{tag}-{i}")],
                    )?;
                    Ok(())
                })
                .unwrap();
            }
        };
        let count_tagged = || -> i64 {
            let conn = get_db().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM agent_audit WHERE conversation_id = ?1",
                params![tag],
                |r| r.get(0),
            )
            .unwrap()
        };
        seed(10);
        assert_eq!(count_tagged(), 10);
        // A huge cap is a no-op (table is far under it).
        trim_table("agent_audit", 1_000_000).unwrap();
        assert_eq!(count_tagged(), 10, "trim below cap is a no-op");
        // Cleanup our marker rows (the global trim test would otherwise affect
        // the shared real DB).
        history::with_write(|tx| {
            tx.execute(
                "DELETE FROM agent_audit WHERE conversation_id = ?1",
                params![tag],
            )?;
            Ok(())
        })
        .unwrap();
    }

    /// `stats()` returns sane (non-erroring) numbers against the real pool.
    #[test]
    fn stats_does_not_error() {
        let _guard = maint_test_lock();
        let s = stats().expect("stats must not error");
        assert!(s.db_bytes >= 0);
        assert!(s.conversations >= 0);
        assert!(s.messages_archived >= 0);
    }

    /// A disabled policy skips the safe phases entirely (and never errors).
    #[test]
    fn disabled_policy_skips_safe_phases() {
        let _guard = maint_test_lock();
        let cfg = MaintenanceConfig {
            enabled: false,
            ..MaintenanceConfig::default()
        };
        let report = run_maintenance(&cfg, Trigger::Scheduled);
        assert!(!report.caps.ran);
        assert!(!report.archive.ran);
        assert!(!report.reclaim.ran);
        assert!(!report.vacuumed);
    }

    /// W2-RAG (2026-06-15): the stale-corpus sweep re-ingests a corpus whose
    /// source folder drifted, and leaves a fresh one untouched. Uses a unique
    /// corpus name + temp dir so it coexists with the shared dev DB.
    /// A workspace folder for the duration of a test; cleared on drop.
    struct TestWorkspace {
        _lock: parking_lot::MutexGuard<'static, ()>,
        dir: tempfile::TempDir,
    }

    impl TestWorkspace {
        fn new() -> Self {
            let lock = crate::agent::workspace::WS_TEST_LOCK.lock();
            let dir = tempfile::tempdir().unwrap();
            let canon = std::fs::canonicalize(dir.path()).unwrap();
            crate::agent::workspace::set_root_for_tests(Some(canon.to_string_lossy().into_owned()))
                .unwrap();
            Self { _lock: lock, dir }
        }

        fn path(&self) -> std::path::PathBuf {
            std::fs::canonicalize(self.dir.path()).unwrap()
        }
    }

    impl Drop for TestWorkspace {
        fn drop(&mut self) {
            crate::agent::workspace::reset_for_tests();
        }
    }

    #[test]
    fn refresh_skips_a_corpus_whose_folder_became_a_link_or_left_the_workspace() {
        let _guard = maint_test_lock();
        let ws = TestWorkspace::new();
        let tag = format!("{}_link", std::process::id());
        let name = format!("__test_refresh_{tag}");
        let dir = ws.path().join("docs");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("doc.txt"), "linkcheck original body text").unwrap();
        crate::rag::ingest_folder(crate::rag::IngestOpts {
            name: name.clone(),
            root: dir.to_string_lossy().into_owned(),
            glob: None,
        })
        .expect("seed ingest");
        let recorded = |n: &str| {
            crate::rag::list_corpora()
                .unwrap()
                .into_iter()
                .find(|c| c.name == n)
                .unwrap()
                .root_path
        };
        let root_before = recorded(&name);

        // The folder is replaced by a link to another folder of the same
        // workspace, so only the link rule can keep it from being read.
        let elsewhere = ws.path().join("other");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(
            elsewhere.join("note.txt"),
            "linkedsecretword should never be indexed",
        )
        .unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &dir).unwrap();
        let linked_hits = || {
            crate::rag::search(&name, "linkedsecretword", 5)
                .unwrap()
                .iter()
                .any(|h| h.snippet.contains("linkedsecretword"))
        };

        let report = refresh_stale_corpora();
        assert!(report.skipped >= 1, "{report:?}");
        assert_eq!(
            recorded(&name),
            root_before,
            "recorded folder must not move"
        );
        assert!(!linked_hits(), "linked folder must not be indexed");
        let opts = |root: &str| crate::rag::IngestOpts {
            name: name.clone(),
            root: root.to_string(),
            glob: None,
        };
        assert!(crate::rag::refresh_corpus(opts(&root_before)).is_err());
        // The staleness badge does not invite a re-index of the link, and the
        // re-index button (which sends the recorded folder back) refuses it,
        // however the recorded path is spelled.
        assert!(crate::rag::corpus_stale(&name).is_err());
        for spelling in [root_before.clone(), format!("{root_before}/")] {
            let e = crate::rag::ingest_folder(opts(&spelling)).unwrap_err();
            assert!(e.to_string().contains("link"), "{e}");
        }
        assert_eq!(recorded(&name), root_before);
        assert!(!linked_hits());

        // Adding the folder the link leads to, by its own path, is the user's
        // choice and indexes it.
        let target = std::fs::canonicalize(&elsewhere).unwrap();
        crate::rag::ingest_folder(opts(&target.to_string_lossy())).expect("chosen folder");
        assert_eq!(recorded(&name), target.to_string_lossy());
        assert!(linked_hits());

        // A real folder, but the workspace is now somewhere else.
        std::fs::write(
            target.join("doc.txt"),
            "linkcheck a longer changed body text",
        )
        .unwrap();
        let other = tempfile::tempdir().unwrap();
        crate::agent::workspace::set_root_for_tests(Some(
            std::fs::canonicalize(other.path())
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        ))
        .unwrap();
        let report = refresh_stale_corpora();
        assert!(report.skipped >= 1, "{report:?}");
        let hits = crate::rag::search(&name, "longer", 5).unwrap();
        assert!(
            !hits.iter().any(|h| h.snippet.contains("longer")),
            "{hits:?}"
        );

        let _ = crate::rag::delete_corpus(&name);
    }

    #[test]
    fn refresh_stale_corpora_reingests_drifted_corpus() {
        let _guard = maint_test_lock();
        let ws = TestWorkspace::new();
        let tag = format!("{}_refr", std::process::id());
        let name = format!("__test_refresh_{tag}");
        let dir = ws.path().join(format!("maint_refresh_{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("doc.txt");
        std::fs::write(&file, "refreshcheck refreshcheck original body text").unwrap();
        crate::rag::ingest_folder(crate::rag::IngestOpts {
            name: name.clone(),
            root: dir.to_string_lossy().into_owned(),
            glob: None,
        })
        .expect("seed ingest");

        // Not stale yet → a sweep refreshes nothing about THIS corpus.
        assert!(!crate::rag::corpus_stale(&name).unwrap());

        // Drift the source (size changes → detected without an mtime bump).
        std::fs::write(
            &file,
            "refreshcheck UPDATED with a clearly longer replacement body text now",
        )
        .unwrap();
        assert!(crate::rag::corpus_stale(&name).unwrap());

        // The sweep re-ingests it. `checked`/`refreshed` are global counts over
        // the shared DB, so assert on the per-corpus effect: it is no longer
        // stale afterwards and the new content is searchable.
        let report = refresh_stale_corpora();
        assert!(report.checked >= 1, "sweep must check at least our corpus");
        assert!(
            !crate::rag::corpus_stale(&name).unwrap(),
            "corpus must no longer be stale after the sweep"
        );
        let hits = crate::rag::search(&name, "UPDATED", 5).unwrap();
        assert!(
            hits.iter().any(|h| h.snippet.contains("UPDATED")),
            "refreshed content must be searchable, got: {hits:?}"
        );

        // Cleanup.
        let _ = crate::rag::delete_corpus(&name);
    }
}
