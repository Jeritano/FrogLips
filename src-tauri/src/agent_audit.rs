//! Persistent audit log for agent tool invocations.
//!
//! Every tool dispatch (from the frontend agent loop) writes a single row to
//! `agent_audit`. Rows are queryable for debugging + analytics. Schema is
//! defined here and installed by `ensure_schema` which is invoked from
//! `history::setup_schema` (idempotent — safe to run on every boot).
//!
//! Failure policy: callers should treat `record()` as best-effort. The
//! frontend wraps the call in a try/catch and never lets a failed audit
//! break the agent loop.

use anyhow::Result;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use crate::history::get_db;

/* ── Schema installer ── */

/// Create the audit table + indexes if absent. Safe to call repeatedly.
/// Invoked from `history::setup_schema` so the migration runs as part of
/// the existing init pass.
pub(crate) fn ensure_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            conversation_id TEXT,
            tool_name TEXT NOT NULL,
            args_json TEXT NOT NULL,
            result_hash TEXT NOT NULL,
            result_size INTEGER NOT NULL,
            duration_ms INTEGER NOT NULL,
            approval TEXT NOT NULL,
            outcome TEXT NOT NULL,
            error_kind TEXT,
            workflow_run_id INTEGER,
            -- WS2: additive numeric sibling for the legacy TEXT conversation_id.
            -- A fresh table gets it here; older DBs gain it via the v24 rung's
            -- guarded ALTER. The TEXT column is unchanged.
            conv_id INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_agent_audit_ts ON agent_audit(ts);
         CREATE INDEX IF NOT EXISTS idx_agent_audit_ts_id ON agent_audit(ts DESC, id DESC);
         CREATE INDEX IF NOT EXISTS idx_agent_audit_conv ON agent_audit(conversation_id);
         CREATE INDEX IF NOT EXISTS idx_agent_audit_workflow_run ON agent_audit(workflow_run_id);
         CREATE TABLE IF NOT EXISTS agent_session_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            conversation_id TEXT NOT NULL,
            iterations INTEGER NOT NULL,
            tool_calls INTEGER NOT NULL,
            total_tool_ms INTEGER NOT NULL,
            total_llm_ms INTEGER NOT NULL,
            prompt_tokens INTEGER NOT NULL,
            completion_tokens INTEGER NOT NULL,
            -- WS2 sibling (nullable INTEGER; legacy conversation_id stays NOT NULL TEXT).
            conv_id INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_agent_session_metrics_ts ON agent_session_metrics(ts);
         CREATE INDEX IF NOT EXISTS idx_agent_session_metrics_ts_id ON agent_session_metrics(ts DESC, id DESC);
         CREATE INDEX IF NOT EXISTS idx_agent_session_metrics_conv ON agent_session_metrics(conversation_id);",
    )?;
    // CRITICAL upgrade-safety (v0.14.1): the `conv_id` sibling column is only
    // ADDED to a pre-v0.14.0 table by the v24/v25 rungs. Indexing it here — the
    // folded v20 rung, which runs BEFORE v24 — referenced a column that does not
    // yet exist on an existing DB → "no such column: conv_id" → the whole
    // migration aborted → DB lockout on every upgrade from <= v0.13.x. Create
    // the conv_id indexes ONLY when the column is actually present (a fresh table
    // gets it from the CREATE TABLE bodies above; an old table gets it + this
    // index via the v24/v25 rung's guarded ALTER). Same guard the rungs use.
    if crate::history::column_exists(conn, "agent_audit", "conv_id")? {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_agent_audit_conv_id ON agent_audit(conv_id);",
        )?;
    }
    if crate::history::column_exists(conn, "agent_session_metrics", "conv_id")? {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_agent_session_metrics_conv_id ON agent_session_metrics(conv_id);",
        )?;
    }
    Ok(())
}

/* ── Public types (serde) ── */

#[derive(Debug, Clone, Deserialize)]
pub struct AuditEntry {
    /// Unix epoch millis. If absent / zero, computed at insert time.
    #[serde(default)]
    pub ts: i64,
    pub conversation_id: Option<String>,
    pub tool_name: String,
    pub args_json: String,
    /// Raw result body — hashed + sized at insert time. Pass `""` if unknown.
    #[serde(default)]
    pub result_body: String,
    pub duration_ms: i64,
    pub approval: String,
    pub outcome: String,
    pub error_kind: Option<String>,
    /// Optional workflow_runs.id (NULL for ad-hoc chat tool calls). Lets the
    /// audit log distinguish workflow-driven activity from interactive
    /// turns, and the workflow UI link directly to the rows produced by a
    /// given run. Schema v12.
    #[serde(default)]
    pub workflow_run_id: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AuditFilter {
    pub conversation_id: Option<String>,
    pub tool_name: Option<String>,
    pub since_ts: Option<i64>,
    pub until_ts: Option<i64>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuditRow {
    pub id: i64,
    pub ts: i64,
    pub conversation_id: Option<String>,
    pub tool_name: String,
    pub args_json: String,
    pub result_hash: String,
    pub result_size: i64,
    pub duration_ms: i64,
    pub approval: String,
    pub outcome: String,
    pub error_kind: Option<String>,
    pub workflow_run_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct AuditStats {
    /// Total tool invocations in the last 24h.
    pub total_calls_24h: i64,
    /// Top 5 most-used tools in the last 24h (descending by count).
    pub top_tools_24h: Vec<TopToolEntry>,
    /// Average duration_ms per tool over the last 24h.
    pub avg_duration_ms_24h: Vec<AvgDurationEntry>,
    /// Tool calls in the last 24h whose `outcome` was `error` (a tool actually
    /// failed — distinct from a policy `denied`). Surfaces a rising
    /// tool-failure signal in the audit UI + health registry.
    pub error_calls_24h: i64,
    /// Fraction of the last-24h calls that errored, in [0.0, 1.0]. `0.0` when
    /// there were no calls in the window.
    pub error_rate_24h: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopToolEntry {
    pub tool_name: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AvgDurationEntry {
    pub tool_name: String,
    pub avg_ms: f64,
}

/* ── Helpers ── */

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse the legacy TEXT `conversation_id` into the numeric `conv_id` sibling
/// (WS2). The frontend passes the conversation id as a string over IPC; the
/// additive INTEGER column lets future joins/cascades use a real FK without
/// changing the TEXT column or the `Option<String>` IPC contract. Only
/// purely-numeric values map to a number; anything else (UUIDs, empty, None)
/// yields `None`, matching the migration backfill semantics.
fn parse_conv_id(text: Option<&str>) -> Option<i64> {
    text.and_then(|s| s.trim().parse::<i64>().ok())
}

/// Insert one audit row. `conv_id` is filled only for a conversation that
/// exists: Flows send id 0, and a chat can be deleted while its run goes on.
fn insert_row(
    conn: &Connection,
    ts: i64,
    entry: &AuditEntry,
    args_capped: &str,
    hash: &str,
    size: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO agent_audit
            (ts, conversation_id, conv_id, tool_name, args_json, result_hash, result_size,
             duration_ms, approval, outcome, error_kind, workflow_run_id)
         VALUES (?1, ?2, (SELECT id FROM conversations WHERE id = ?3),
                 ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            ts,
            entry.conversation_id,
            parse_conv_id(entry.conversation_id.as_deref()),
            entry.tool_name,
            args_capped,
            hash,
            size,
            entry.duration_ms,
            entry.approval,
            entry.outcome,
            entry.error_kind,
            entry.workflow_run_id,
        ],
    )?;
    Ok(())
}

/// [`insert_row`] for a session metrics row.
fn insert_metrics(conn: &Connection, ts: i64, entry: &SessionMetricsEntry) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO agent_session_metrics
            (ts, conversation_id, conv_id, iterations, tool_calls, total_tool_ms,
             total_llm_ms, prompt_tokens, completion_tokens)
         VALUES (?1, ?2, (SELECT id FROM conversations WHERE id = ?3),
                 ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            ts,
            entry.conversation_id,
            parse_conv_id(Some(entry.conversation_id.as_str())),
            entry.iterations,
            entry.tool_calls,
            entry.total_tool_ms,
            entry.total_llm_ms,
            entry.prompt_tokens,
            entry.completion_tokens,
        ],
    )?;
    Ok(())
}

/// SHA-256 truncated to first 16 hex chars (64 bits) — enough to dedupe
/// identical results without bloating the index.
fn hash_result(body: &str) -> String {
    let mut h = Sha256::new();
    h.update(body.as_bytes());
    let digest = h.finalize();
    let full = format!("{:x}", digest);
    full.chars().take(16).collect()
}

/* ── Public API ── */

/// Max bytes stored in `args_json` per audit row. Without a cap, a single
/// `write_file` with a 200 KB body or a `multi_edit` with dozens of large
/// edits balloons the audit table — the TS-side redactor already truncates
/// well-known body fields, but unrecognised tools pass args verbatim.
/// Truncated payloads carry a trailing marker so a reviewer knows the row
/// is incomplete. Data-layer audit C4 (2026-05-24).
pub const MAX_ARGS_JSON_BYTES: usize = 32 * 1024;

/// The `(result_hash, result_size, args_json)` actually stored for `entry`.
/// Args are redacted here so no caller can skip it, then capped. A typed
/// answer (`ask_user`) gets no digest and no size: an unsalted hash of a
/// short code could be reversed offline, and its length narrows a guess.
fn storable_fields(entry: &AuditEntry) -> (String, i64, String) {
    let typed = entry.tool_name == "ask_user";
    let hash = if typed {
        String::new()
    } else {
        hash_result(&entry.result_body)
    };
    let size = if typed {
        0
    } else {
        entry.result_body.len() as i64
    };
    let args = crate::redact::redact_json_text(&entry.args_json);
    let args_capped = if args.len() > MAX_ARGS_JSON_BYTES {
        // Walk back to a UTF-8 char boundary so the trailing marker stays
        // valid text (the value is no longer parseable as JSON, but
        // downstream consumers `SUBSTR` / display it as text).
        let mut cut = MAX_ARGS_JSON_BYTES;
        while cut > 0 && !args.is_char_boundary(cut) {
            cut -= 1;
        }
        let mut s = String::with_capacity(cut + 64);
        s.push_str(&args[..cut]);
        s.push_str(&format!(
            "…[truncated {} bytes from {}-byte args]",
            args.len() - cut,
            args.len()
        ));
        s
    } else {
        args
    };
    (hash, size, args_capped)
}

/// Insert one audit row. Errors are returned (caller decides whether to swallow).
pub fn record(entry: AuditEntry) -> Result<()> {
    let ts = if entry.ts > 0 { entry.ts } else { now_millis() };
    let (hash, size, args_capped) = storable_fields(&entry);
    // WS3: route through the single-writer gate. The INSERT + periodic trim
    // share the one serialized IMMEDIATE transaction.
    let trimmed = crate::history::with_write(|tx| {
        insert_row(tx, ts, &entry, &args_capped, &hash, size)?;
        // Audit A07: self-bound on insert so the table can't grow without limit
        // (the only purge was a manual IPC nothing called). Best-effort, every 256th
        // insert, keep the newest MAX_AUDIT_ROWS by id. Cheap + non-fatal.
        //
        // perf (low): the counter is seeded at 1 and we test `fetch_add(1)+1` so the
        // first insert of the process is tick 1 (not 0) — a fresh `AtomicU64::new(0)`
        // returns 0 on its first read, and `0.is_multiple_of(256)` would fire a
        // needless cold-start trim. The trim itself is a contiguous primary-key
        // range delete keyed off `id` (monotonic AUTOINCREMENT) rather than a
        // `rowid NOT IN (… LIMIT 50000)` anti-join, so it uses the PK index instead
        // of materializing + probing up to 50k rowids per row.
        const MAX_AUDIT_ROWS: i64 = 50_000;
        static INSERTS_SINCE_TRIM: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0);
        if (INSERTS_SINCE_TRIM.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1)
            .is_multiple_of(256)
        {
            // Delete everything older than the MAX_AUDIT_ROWS-th newest id. The
            // subquery returns NULL (no row) until the table exceeds the cap, in
            // which case `id < NULL` matches nothing — so this is a no-op range
            // delete on a small table and a single contiguous PK-index sweep once
            // the cap is reached.
            // OFFSET is the 0-indexed position of the MAX_AUDIT_ROWS-th newest id,
            // i.e. MAX_AUDIT_ROWS - 1; deleting `id <` that keeps exactly the newest
            // MAX_AUDIT_ROWS (OFFSET MAX_AUDIT_ROWS would keep one row too many).
            return Ok(tx
                .execute(
                    "DELETE FROM agent_audit WHERE id < \
                     (SELECT id FROM agent_audit ORDER BY id DESC LIMIT 1 OFFSET ?1)",
                    params![MAX_AUDIT_ROWS - 1],
                )
                .unwrap_or(0));
        }
        Ok(0)
    })?;
    if trimmed > 0 {
        crate::history::empty_wal_after_delete();
    }
    Ok(())
}

/// Paginated query. Defaults: limit=100 (capped at 1000), offset=0.
pub fn list(filter: AuditFilter) -> Result<Vec<AuditRow>> {
    let conn = get_db()?;
    let limit = filter.limit.unwrap_or(100).clamp(1, 1000);
    let offset = filter.offset.unwrap_or(0).max(0);

    // Build a dynamic WHERE while keeping all values parameterised.
    let mut sql = String::from(
        "SELECT id, ts, conversation_id, tool_name, args_json, result_hash,
                result_size, duration_ms, approval, outcome, error_kind,
                workflow_run_id
         FROM agent_audit",
    );
    let mut clauses: Vec<&'static str> = Vec::new();
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if filter.conversation_id.is_some() {
        clauses.push("conversation_id = ?");
        binds.push(Box::new(filter.conversation_id.clone().unwrap()));
    }
    if filter.tool_name.is_some() {
        clauses.push("tool_name = ?");
        binds.push(Box::new(filter.tool_name.clone().unwrap()));
    }
    if let Some(s) = filter.since_ts {
        clauses.push("ts >= ?");
        binds.push(Box::new(s));
    }
    if let Some(u) = filter.until_ts {
        clauses.push("ts <= ?");
        binds.push(Box::new(u));
    }
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(" ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?");
    binds.push(Box::new(limit));
    binds.push(Box::new(offset));

    let mut stmt = conn.prepare(&sql)?;
    let params_refs: Vec<&dyn rusqlite::ToSql> = binds
        .iter()
        .map(|b| b.as_ref() as &dyn rusqlite::ToSql)
        .collect();
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_refs), |r| {
            Ok(AuditRow {
                id: r.get(0)?,
                ts: r.get(1)?,
                conversation_id: r.get(2)?,
                tool_name: r.get(3)?,
                args_json: r.get(4)?,
                result_hash: r.get(5)?,
                result_size: r.get(6)?,
                duration_ms: r.get(7)?,
                approval: r.get(8)?,
                outcome: r.get(9)?,
                error_kind: r.get(10)?,
                workflow_run_id: r.get(11)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Housekeeping: drop rows older than `days` days. Returns rows deleted.
pub fn purge_older_than(days: u32) -> Result<usize> {
    let cutoff = now_millis() - (days as i64) * 86_400_000;
    // WS3: single-writer gate.
    let n = crate::history::with_write(|tx| {
        let n = tx.execute("DELETE FROM agent_audit WHERE ts < ?1", params![cutoff])?;
        Ok(n)
    })?;
    if n > 0 {
        crate::history::empty_wal_after_delete();
    }
    Ok(n)
}

/// Quick counts: 24h totals, top 5 tools, avg duration per tool.
pub fn stats() -> Result<AuditStats> {
    let conn = get_db()?;
    let cutoff = now_millis() - 24 * 60 * 60 * 1000;

    let total_calls_24h: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_audit WHERE ts >= ?1",
        params![cutoff],
        |r| r.get(0),
    )?;

    // Failed tool calls in the window. Only `outcome = 'error'` counts as a
    // tool *failure* — `denied` is a policy decision, `dry_run`/`duplicate`/
    // `stall_guard` are loop bookkeeping, none of which signal a broken tool.
    let error_calls_24h: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_audit WHERE ts >= ?1 AND outcome = 'error'",
        params![cutoff],
        |r| r.get(0),
    )?;
    let error_rate_24h = if total_calls_24h > 0 {
        error_calls_24h as f64 / total_calls_24h as f64
    } else {
        0.0
    };
    // Roll the failure rate into the health registry so a high error rate shows
    // up on the "Degraded" pill + Diagnostics panel, not just buried in the
    // audit table. Purely observational — never alters control flow.
    crate::health::record_tool_failure_rate(total_calls_24h, error_calls_24h, error_rate_24h);

    let mut stmt = conn.prepare(
        "SELECT tool_name, COUNT(*) AS c
           FROM agent_audit
          WHERE ts >= ?1
          GROUP BY tool_name
          ORDER BY c DESC
          LIMIT 5",
    )?;
    let top_tools_24h = stmt
        .query_map(params![cutoff], |r| {
            Ok(TopToolEntry {
                tool_name: r.get(0)?,
                count: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT tool_name, AVG(duration_ms) AS avg_ms
           FROM agent_audit
          WHERE ts >= ?1
          GROUP BY tool_name
          ORDER BY avg_ms DESC",
    )?;
    let avg_duration_ms_24h = stmt
        .query_map(params![cutoff], |r| {
            Ok(AvgDurationEntry {
                tool_name: r.get(0)?,
                avg_ms: r.get::<_, f64>(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    Ok(AuditStats {
        total_calls_24h,
        top_tools_24h,
        avg_duration_ms_24h,
        error_calls_24h,
        error_rate_24h,
    })
}

/* ── Session metrics (recorded once per `runAgentLoop` exit) ── */

#[derive(Debug, Clone, Deserialize)]
pub struct SessionMetricsEntry {
    #[serde(default)]
    pub ts: i64,
    pub conversation_id: String,
    pub iterations: i64,
    pub tool_calls: i64,
    pub total_tool_ms: i64,
    pub total_llm_ms: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionMetricsRow {
    pub id: i64,
    pub ts: i64,
    pub conversation_id: String,
    pub iterations: i64,
    pub tool_calls: i64,
    pub total_tool_ms: i64,
    pub total_llm_ms: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

pub fn session_metrics_record(entry: SessionMetricsEntry) -> Result<()> {
    let ts = if entry.ts > 0 { entry.ts } else { now_millis() };
    // WS3: single-writer gate.
    crate::history::with_write(|tx| {
        insert_metrics(tx, ts, &entry)?;
        Ok(())
    })
}

pub fn session_metrics_query(filter: AuditFilter) -> Result<Vec<SessionMetricsRow>> {
    session_metrics_rows(filter, false)
}

/// Rows in time order. The limit keeps the oldest matching rows, or with
/// `newest` the latest ones.
fn session_metrics_rows(filter: AuditFilter, newest: bool) -> Result<Vec<SessionMetricsRow>> {
    let conn = get_db()?;
    let limit = filter.limit.unwrap_or(1000).clamp(1, 10_000);
    let offset = filter.offset.unwrap_or(0).max(0);

    let mut sql = String::from(
        "SELECT id, ts, conversation_id, iterations, tool_calls,
                total_tool_ms, total_llm_ms, prompt_tokens, completion_tokens
         FROM agent_session_metrics",
    );
    let mut clauses: Vec<&'static str> = Vec::new();
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(c) = &filter.conversation_id {
        clauses.push("conversation_id = ?");
        binds.push(Box::new(c.clone()));
    }
    if let Some(s) = filter.since_ts {
        clauses.push("ts >= ?");
        binds.push(Box::new(s));
    }
    if let Some(u) = filter.until_ts {
        clauses.push("ts <= ?");
        binds.push(Box::new(u));
    }
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    if newest {
        sql = format!(
            "SELECT * FROM ({sql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?)
              ORDER BY ts ASC, id ASC"
        );
    } else {
        sql.push_str(" ORDER BY ts ASC, id ASC LIMIT ? OFFSET ?");
    }
    binds.push(Box::new(limit));
    binds.push(Box::new(offset));

    let mut stmt = conn.prepare(&sql)?;
    let params_refs: Vec<&dyn rusqlite::ToSql> = binds
        .iter()
        .map(|b| b.as_ref() as &dyn rusqlite::ToSql)
        .collect();
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_refs), |r| {
            Ok(SessionMetricsRow {
                id: r.get(0)?,
                ts: r.get(1)?,
                conversation_id: r.get(2)?,
                iterations: r.get(3)?,
                tool_calls: r.get(4)?,
                total_tool_ms: r.get(5)?,
                total_llm_ms: r.get(6)?,
                prompt_tokens: r.get(7)?,
                completion_tokens: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/* ── Dashboard summary (one-shot aggregate) ── */

#[derive(Debug, Clone, Serialize)]
pub struct ToolLatencyRow {
    pub tool_name: String,
    pub count: i64,
    pub avg_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub max_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApprovalCount {
    pub approval: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct DashboardSummary {
    pub window_since_ts: i64,
    pub window_until_ts: i64,
    pub tool_counts: Vec<TopToolEntry>,
    pub tool_latency: Vec<ToolLatencyRow>,
    pub approval_counts: Vec<ApprovalCount>,
    pub session_metrics: Vec<SessionMetricsRow>,
    pub total_prompt_tokens: i64,
    pub total_completion_tokens: i64,
}

fn percentile(sorted: &[i64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0] as f64;
    }
    let rank = p * (sorted.len() as f64 - 1.0);
    let lo = rank.floor() as usize;
    let hi = rank.ceil() as usize;
    if lo == hi {
        return sorted[lo] as f64;
    }
    let frac = rank - lo as f64;
    sorted[lo] as f64 + (sorted[hi] as f64 - sorted[lo] as f64) * frac
}

pub fn dashboard_summary(filter: AuditFilter) -> Result<DashboardSummary> {
    let conn = get_db()?;
    let now = now_millis();
    let since = filter.since_ts.unwrap_or(0);
    let until = filter.until_ts.unwrap_or(now);

    // Tool counts (top 15 by descending count).
    let mut stmt = conn.prepare(
        "SELECT tool_name, COUNT(*) AS c
           FROM agent_audit
          WHERE ts >= ?1 AND ts <= ?2
          GROUP BY tool_name
          ORDER BY c DESC
          LIMIT 15",
    )?;
    let tool_counts: Vec<TopToolEntry> = stmt
        .query_map(params![since, until], |r| {
            Ok(TopToolEntry {
                tool_name: r.get(0)?,
                count: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    // Tool latency. perf (low): count/avg/max are exact aggregates pushed into
    // SQL (grouped on the ts index) so we never materialize them in Rust. Only
    // the durations needed for percentiles are pulled, and that pull is capped
    // to the most-recent LATENCY_SAMPLE_CAP rows per tool via a windowed
    // ROW_NUMBER() — previously this pulled *every* duration in the window
    // (up to the 50k table cap) into a per-tool Vec on every dashboard refresh.
    // p50/p95 are therefore approximate over the most-recent N samples once a
    // tool exceeds the cap (count/avg/max stay exact over the full window).
    const LATENCY_SAMPLE_CAP: i64 = 5_000;

    // Exact aggregates per tool.
    let mut stmt = conn.prepare(
        "SELECT tool_name, COUNT(*) AS c, AVG(duration_ms) AS a, MAX(duration_ms) AS m
           FROM agent_audit
          WHERE ts >= ?1 AND ts <= ?2
          GROUP BY tool_name",
    )?;
    let mut tool_latency: Vec<ToolLatencyRow> = stmt
        .query_map(params![since, until], |r| {
            Ok(ToolLatencyRow {
                tool_name: r.get(0)?,
                count: r.get(1)?,
                avg_ms: r.get::<_, f64>(2)?,
                p50_ms: 0.0,
                p95_ms: 0.0,
                max_ms: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    // Percentile samples: most-recent N durations per tool (capped). Computed
    // in Rust because SQLite has no built-in percentile function.
    let mut samples: HashMap<String, Vec<i64>> = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT tool_name, duration_ms FROM (
             SELECT tool_name, duration_ms,
                    ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY id DESC) AS rn
               FROM agent_audit
              WHERE ts >= ?1 AND ts <= ?2
         ) WHERE rn <= ?3",
    )?;
    let rows = stmt.query_map(params![since, until, LATENCY_SAMPLE_CAP], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })?;
    for row in rows {
        let (name, dur) = row?;
        samples.entry(name).or_default().push(dur);
    }
    drop(stmt);
    for row in &mut tool_latency {
        if let Some(durs) = samples.get_mut(&row.tool_name) {
            durs.sort_unstable();
            row.p50_ms = percentile(durs, 0.50);
            row.p95_ms = percentile(durs, 0.95);
        }
    }
    tool_latency.sort_by_key(|r| std::cmp::Reverse(r.count));

    // Approval counts.
    let mut stmt = conn.prepare(
        "SELECT approval, COUNT(*) AS c
           FROM agent_audit
          WHERE ts >= ?1 AND ts <= ?2 AND outcome <> 'dry_run'
          GROUP BY approval",
    )?;
    let mut approval_counts: Vec<ApprovalCount> = stmt
        .query_map(params![since, until], |r| {
            Ok(ApprovalCount {
                approval: r.get(0)?,
                count: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // Dry runs are recorded under approval=auto but the dashboard renders them
    // as a slice of their own, so they are counted only there.
    drop(stmt);
    let dry_run: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_audit
           WHERE ts >= ?1 AND ts <= ?2 AND outcome = 'dry_run'",
        params![since, until],
        |r| r.get(0),
    )?;
    if dry_run > 0 {
        approval_counts.push(ApprovalCount {
            approval: "dry_run".into(),
            count: dry_run,
        });
    }

    // Session metrics rows in the window.
    let session_metrics = session_metrics_rows(
        AuditFilter {
            since_ts: Some(since),
            until_ts: Some(until),
            limit: Some(10_000),
            ..AuditFilter::default()
        },
        true,
    )?;
    let total_prompt_tokens: i64 = session_metrics.iter().map(|r| r.prompt_tokens).sum();
    let total_completion_tokens: i64 = session_metrics.iter().map(|r| r.completion_tokens).sum();

    Ok(DashboardSummary {
        window_since_ts: since,
        window_until_ts: until,
        tool_counts,
        tool_latency,
        approval_counts,
        session_metrics,
        total_prompt_tokens,
        total_completion_tokens,
    })
}

/* ── Internal: small helper for callers that want a structured args map ── */

/// Convenience: serialize args (truncating large `content` fields for
/// write_file / edit_file / multi_edit) to bounded JSON. Used exclusively
/// by the tests below; the live agent loop performs the equivalent
/// truncation in TS before sending args over IPC. Gated to `cfg(test)`
/// so the dead-code warning stays clean on prod builds while the helper
/// remains available for the existing test coverage.
#[cfg(test)]
pub fn redact_args(tool: &str, args: &serde_json::Value) -> String {
    fn truncate_str(s: &str, max: usize) -> String {
        if s.chars().count() <= max {
            s.to_string()
        } else {
            let mut out: String = s.chars().take(max).collect();
            out.push_str("...");
            out
        }
    }

    if let Some(obj) = args.as_object() {
        let mut copy: HashMap<String, serde_json::Value> =
            obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let bulky_fields: &[&str] = match tool {
            "write_file" => &["content"],
            "edit_file" => &["old_string", "new_string"],
            "multi_edit" => &[],
            _ => &[],
        };
        for f in bulky_fields {
            if let Some(serde_json::Value::String(s)) = copy.get(*f) {
                copy.insert(
                    (*f).to_string(),
                    serde_json::Value::String(truncate_str(s, 256)),
                );
            }
        }
        serde_json::to_string(&copy).unwrap_or_else(|_| "{}".to_string())
    } else {
        args.to_string()
    }
}

/* ── Tests ── */

#[cfg(test)]
mod tests {
    use super::*;

    // Build an isolated in-memory connection so tests don't touch the real
    // db pool used by other modules. We exercise the SQL we actually run
    // in production by sharing `ensure_schema` + the exact statements.
    fn fresh_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        ensure_schema(&conn).expect("schema install");
        conn
    }

    fn insert(conn: &Connection, e: AuditEntry) -> i64 {
        let ts = if e.ts > 0 { e.ts } else { now_millis() };
        let hash = hash_result(&e.result_body);
        let size = e.result_body.len() as i64;
        conn.execute(
            "INSERT INTO agent_audit
                (ts, conversation_id, tool_name, args_json, result_hash, result_size,
                 duration_ms, approval, outcome, error_kind)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                ts,
                e.conversation_id,
                e.tool_name,
                e.args_json,
                hash,
                size,
                e.duration_ms,
                e.approval,
                e.outcome,
                e.error_kind,
            ],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn stored_args_are_redacted_by_name_and_shape() {
        let e = AuditEntry {
            ts: 1,
            conversation_id: None,
            tool_name: "http_request".into(),
            args_json: concat!(
                r#"{"url":"https://api.example/v1","headers":{"x-api-key":"opaque-key-value"},"#,
                r#""body":"sk-ant-"#,
                r#"api03-AAAAAAAAAAAAAAAAAAAAAAAA"}"#
            )
            .into(),
            result_body: "ok".into(),
            duration_ms: 1,
            approval: "approved".into(),
            outcome: "ok".into(),
            error_kind: None,
            workflow_run_id: None,
        };
        let (hash, size, args) = storable_fields(&e);
        assert!(!args.contains("opaque-key-value"), "{args}");
        assert!(!args.contains("sk-ant-api03"), "{args}");
        assert!(args.contains("api.example"), "{args}");
        assert_eq!(hash, hash_result("ok"));
        assert_eq!(size, 2);
    }

    #[test]
    fn typed_answers_get_no_digest() {
        let e = AuditEntry {
            ts: 1,
            conversation_id: None,
            tool_name: "ask_user".into(),
            args_json: r#"{"question":"code?"}"#.into(),
            result_body: "482913".into(),
            duration_ms: 1,
            approval: "auto".into(),
            outcome: "ok".into(),
            error_kind: None,
            workflow_run_id: None,
        };
        let (hash, size, args) = storable_fields(&e);
        assert!(hash.is_empty());
        assert_eq!(size, 0, "the answer's length is not recorded");
        assert!(args.contains("code?"));
    }

    #[test]
    fn schema_is_idempotent() {
        let conn = fresh_db();
        // Re-running ensure_schema must not error.
        ensure_schema(&conn).unwrap();
        ensure_schema(&conn).unwrap();
    }

    #[test]
    fn record_and_list_round_trip() {
        let conn = fresh_db();
        let now = now_millis();
        insert(
            &conn,
            AuditEntry {
                ts: now,
                conversation_id: Some("c1".into()),
                tool_name: "read_file".into(),
                args_json: r#"{"path":"/tmp/x"}"#.into(),
                result_body: r#"{"ok":true}"#.into(),
                duration_ms: 12,
                approval: "auto".into(),
                outcome: "ok".into(),
                error_kind: None,
                workflow_run_id: None,
            },
        );

        let mut stmt = conn
            .prepare(
                "SELECT tool_name, conversation_id, approval, outcome, result_size
                 FROM agent_audit ORDER BY id DESC LIMIT 1",
            )
            .unwrap();
        let row: (String, Option<String>, String, String, i64) = stmt
            .query_row([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap();
        assert_eq!(row.0, "read_file");
        assert_eq!(row.1.as_deref(), Some("c1"));
        assert_eq!(row.2, "auto");
        assert_eq!(row.3, "ok");
        assert_eq!(row.4, r#"{"ok":true}"#.len() as i64);
    }

    #[test]
    fn redact_args_truncates_write_file_content() {
        let big: String = "x".repeat(1000);
        let args = serde_json::json!({ "path": "/a", "content": big });
        let s = redact_args("write_file", &args);
        // Should contain the path verbatim but not the entire 1000-char content.
        assert!(s.contains("\"/a\""));
        assert!(!s.contains(&"x".repeat(1000)));
        assert!(s.contains("..."));
    }

    #[test]
    fn redact_args_leaves_other_tools_alone() {
        let args = serde_json::json!({ "path": "/a", "pattern": "abc" });
        let s = redact_args("search_files", &args);
        assert!(s.contains("\"abc\""));
        assert!(s.contains("\"/a\""));
    }

    #[test]
    fn session_metrics_table_exists_and_idempotent() {
        let conn = fresh_db();
        // Re-running ensure_schema must not error and the new table must exist
        // (sanity-checked via an insert against the new shape).
        ensure_schema(&conn).unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO agent_session_metrics
                (ts, conversation_id, iterations, tool_calls, total_tool_ms,
                 total_llm_ms, prompt_tokens, completion_tokens)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                now_millis(),
                "conv-1",
                5_i64,
                2_i64,
                12_i64,
                34_i64,
                100_i64,
                200_i64
            ],
        )
        .unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM agent_session_metrics", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn empty_db_summary_aggregations_are_zeroed() {
        // The public summary fn requires the shared get_db() pool, but the
        // aggregation queries themselves are exactly what we'd run there.
        // Verify that on a freshly-installed schema each aggregation returns
        // zero rows / zero totals — the dashboard relies on this for its
        // empty-state rendering.
        let conn = fresh_db();
        let now = now_millis();
        let cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_audit WHERE ts >= ?1 AND ts <= ?2",
                params![0_i64, now],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cnt, 0);
        let sm_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM agent_session_metrics", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(sm_cnt, 0);
        // percentile helper handles empty + single element correctly.
        assert_eq!(percentile(&[], 0.5), 0.0);
        assert_eq!(percentile(&[42], 0.95), 42.0);
        assert_eq!(percentile(&[1, 2, 3, 4], 0.5), 2.5);
    }

    #[test]
    fn trim_range_delete_keeps_newest_and_is_noop_below_cap() {
        // Mirrors the production trim in record(): a contiguous primary-key
        // range delete keeping the newest CAP rows by id. perf (low) — verifies
        // the range delete is a no-op below the cap and keeps exactly the newest
        // CAP rows once exceeded (same retention as the old NOT-IN anti-join).
        let conn = fresh_db();
        const CAP: i64 = 5;
        let now = now_millis();
        let trim = |conn: &Connection| {
            conn.execute(
                "DELETE FROM agent_audit WHERE id < \
                 (SELECT id FROM agent_audit ORDER BY id DESC LIMIT 1 OFFSET ?1)",
                params![CAP - 1],
            )
            .unwrap()
        };

        // Below the cap: subquery yields no row → `id < NULL` matches nothing.
        for i in 0..CAP {
            insert(
                &conn,
                AuditEntry {
                    ts: now + i,
                    conversation_id: None,
                    tool_name: "t".into(),
                    args_json: "{}".into(),
                    result_body: "".into(),
                    duration_ms: i,
                    approval: "auto".into(),
                    outcome: "ok".into(),
                    error_kind: None,
                    workflow_run_id: None,
                },
            );
        }
        assert_eq!(trim(&conn), 0, "trim must be a no-op at or below the cap");

        // Push past the cap; trim must drop the oldest, leaving the newest CAP.
        for i in CAP..(CAP + 3) {
            insert(
                &conn,
                AuditEntry {
                    ts: now + i,
                    conversation_id: None,
                    tool_name: "t".into(),
                    args_json: "{}".into(),
                    result_body: "".into(),
                    duration_ms: i,
                    approval: "auto".into(),
                    outcome: "ok".into(),
                    error_kind: None,
                    workflow_run_id: None,
                },
            );
        }
        assert_eq!(trim(&conn), 3, "trim must delete the rows beyond the cap");
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM agent_audit", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, CAP);
        // The surviving rows are the newest CAP (largest durations we inserted).
        let min_dur: i64 = conn
            .query_row("SELECT MIN(duration_ms) FROM agent_audit", [], |r| r.get(0))
            .unwrap();
        assert_eq!(min_dur, 3, "oldest survivor is the (total-CAP)th insert");
    }

    #[test]
    fn error_stats_count_only_error_outcomes() {
        // Mirrors the failure-rate aggregation in stats(): only `outcome =
        // 'error'` is a tool failure; denied/dry_run/ok are excluded. Runs the
        // exact SQL against an in-memory DB (stats() needs the shared pool).
        let conn = fresh_db();
        let now = now_millis();
        let mk = |outcome: &str| AuditEntry {
            ts: now,
            conversation_id: None,
            tool_name: "t".into(),
            args_json: "{}".into(),
            result_body: "".into(),
            duration_ms: 1,
            approval: "auto".into(),
            outcome: outcome.into(),
            error_kind: None,
            workflow_run_id: None,
        };
        for o in ["ok", "ok", "error", "error", "denied", "dry_run"] {
            insert(&conn, mk(o));
        }
        let cutoff = now - 24 * 60 * 60 * 1000;
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_audit WHERE ts >= ?1",
                params![cutoff],
                |r| r.get(0),
            )
            .unwrap();
        let errors: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_audit WHERE ts >= ?1 AND outcome = 'error'",
                params![cutoff],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(total, 6);
        assert_eq!(errors, 2, "only 'error' rows count as failures");
        let rate = errors as f64 / total as f64;
        assert!((rate - 2.0 / 6.0).abs() < 1e-9);
    }

    #[test]
    fn hash_is_stable_and_truncated() {
        let a = hash_result("hello");
        let b = hash_result("hello");
        assert_eq!(a, b);
        assert_eq!(a.len(), 16);
        // SHA-256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
        assert_eq!(a, "2cf24dba5fb0a30e");
    }

    fn call(ts: i64, conversation: &str, outcome: &str) -> AuditEntry {
        AuditEntry {
            ts,
            conversation_id: Some(conversation.into()),
            tool_name: "read_file".into(),
            args_json: "{}".into(),
            result_body: String::new(),
            duration_ms: 1,
            approval: "auto".into(),
            outcome: outcome.into(),
            error_kind: None,
            workflow_run_id: None,
        }
    }

    fn metrics(ts: i64, conversation: &str) -> SessionMetricsEntry {
        SessionMetricsEntry {
            ts,
            conversation_id: conversation.into(),
            iterations: 1,
            tool_calls: 1,
            total_tool_ms: 1,
            total_llm_ms: 1,
            prompt_tokens: 1,
            completion_tokens: 1,
        }
    }

    #[test]
    fn a_run_without_a_stored_conversation_is_still_recorded() {
        let conn = fresh_db();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             DROP INDEX IF EXISTS idx_agent_audit_conv_id;
             CREATE TABLE conversations (id INTEGER PRIMARY KEY);
             INSERT INTO conversations (id) VALUES (3);
             ALTER TABLE agent_audit DROP COLUMN conv_id;
             ALTER TABLE agent_audit ADD COLUMN conv_id INTEGER REFERENCES conversations(id);",
        )
        .unwrap_or_else(|e| panic!("{e}"));
        // Flows send 0.
        insert_row(&conn, 1, &call(1, "0", "ok"), "{}", "", 0).unwrap();
        insert_row(&conn, 2, &call(2, "3", "ok"), "{}", "", 0).unwrap();
        insert_metrics(&conn, 1, &metrics(1, "0")).unwrap();
        let ids: Vec<Option<i64>> = conn
            .prepare("SELECT conv_id FROM agent_audit ORDER BY ts")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(ids, vec![None, Some(3)]);
    }

    #[test]
    fn the_dashboard_counts_a_dry_run_once_and_keeps_the_newest_sessions() {
        // A time range no other test writes to.
        const AT: i64 = 7_000_000;
        record(call(AT + 1, "0", "ok")).unwrap();
        record(call(AT + 2, "0", "dry_run")).unwrap();
        for i in 1..=3 {
            session_metrics_record(metrics(AT + i, "0")).unwrap();
        }
        let window = AuditFilter {
            since_ts: Some(AT),
            until_ts: Some(AT + 10),
            ..AuditFilter::default()
        };
        let summary = dashboard_summary(window.clone()).unwrap();
        let total: i64 = summary.approval_counts.iter().map(|a| a.count).sum();
        assert_eq!(total, 2);
        let limited = AuditFilter {
            limit: Some(2),
            ..window
        };
        let times: Vec<i64> = session_metrics_rows(limited, true)
            .unwrap()
            .iter()
            .map(|r| r.ts)
            .collect();
        assert_eq!(times, vec![AT + 2, AT + 3]);
    }
}
