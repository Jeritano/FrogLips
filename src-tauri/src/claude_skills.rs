//! Claude Skills library — a global catalog of Anthropic-format "Claude Skill"
//! folders the user has imported. Each row stores the parsed `SKILL.md`
//! frontmatter (`name`, `description`, optional `allowed-tools`) plus the
//! full markdown body, the absolute path to the source folder, and two
//! per-skill toggles:
//!
//!   * `enabled` — when true, the skill appears in the agent's list-skills
//!     tool output (stub: name + description only). New imports start
//!     disabled; the user turns a skill on after reviewing it.
//!   * `pinned`  — when true, the full `body_md` is added to the context of
//!     interactive agent runs and its `allowed-tools` limit applies there.
//!     Defaults to false.
//!
//! Each row also carries a free-text `category` (parsed from the optional
//! `category:` frontmatter key) used by the Skills & Tools hub to group
//! skills. Absent / blank → "General".
//!
//! Schema (created by the v15 migration; see `ensure_claude_skills_tables`).
//! The `category` column is added by the forward-only v31 migration rung
//! (`ensure_claude_skills_category_column`) for DBs that predate it:
//!
//! ```sql
//! CREATE TABLE claude_skills (
//!     id                 INTEGER PRIMARY KEY AUTOINCREMENT,
//!     name               TEXT NOT NULL UNIQUE,
//!     description        TEXT NOT NULL,
//!     body_md            TEXT NOT NULL,
//!     allowed_tools_json TEXT,
//!     source_path        TEXT NOT NULL,
//!     imported_at        INTEGER NOT NULL,
//!     enabled            INTEGER NOT NULL DEFAULT 1,
//!     pinned             INTEGER NOT NULL DEFAULT 0,
//!     category           TEXT
//! );
//! ```
//!
//! Validation lives at import time so the row never holds garbage:
//!   * frontmatter must parse as YAML between two `---` fences,
//!   * `name`: 1..=64 chars, `[A-Za-z0-9_-]+`,
//!   * `description`: 1..=512 chars,
//!   * `body_md`: ≤256 KiB,
//!   * `allowed-tools` (if present) is a JSON-encoded string array.
//!
//! Re-importing the same folder with `overwrite=true` updates the row in
//! place but preserves the user's `enabled` and `pinned` toggles — overwrite
//! is "the SKILL.md on disk changed", not "reset my prefs".

use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use rusqlite::{params, Connection};
use serde::Serialize;

use crate::history::{get_db, now_unix};

/// Hard cap on `name` length (chars; ASCII so chars == bytes).
pub const MAX_NAME_LEN: usize = 64;
/// Hard cap on `description` length (chars).
pub const MAX_DESCRIPTION_LEN: usize = 512;
/// Hard cap on `body_md` size (bytes). 256 KiB — generous for prose-heavy
/// skills, bounded so a malformed import can't blow the SQLite row budget or
/// later balloon the system prompt when the skill is pinned.
pub const MAX_BODY_BYTES: usize = 256 * 1024;
/// Hard cap on `category` length (chars). Generous for a grouping label.
pub const MAX_CATEGORY_LEN: usize = 64;
/// Hard cap on the whole `SKILL.md` file (bytes), checked before it is read.
pub const MAX_SKILL_MD_BYTES: u64 = (MAX_BODY_BYTES + 64 * 1024) as u64;
/// Hard cap on the YAML frontmatter (bytes), checked before it is parsed, so
/// alias expansion cannot balloon memory.
pub const MAX_FRONTMATTER_BYTES: usize = 16 * 1024;
/// Caps on the declared `allowed-tools` list.
pub const MAX_ALLOWED_TOOLS: usize = 64;
pub const MAX_ALLOWED_TOOL_LEN: usize = 128;
/// Category used when a SKILL.md omits `category:` (or leaves it blank) and
/// for rows imported before the column existed (stored NULL → read as this).
pub const DEFAULT_CATEGORY: &str = "General";

static NAME_RE: Lazy<Regex> = Lazy::new(|| crate::fixed::fixed_regex!(r"^[A-Za-z0-9_-]+$"));

#[derive(Debug, Clone, Serialize)]
pub struct ClaudeSkillRow {
    pub id: i64,
    pub name: String,
    pub description: String,
    pub body_md: String,
    pub allowed_tools_json: Option<String>,
    pub source_path: String,
    pub imported_at: i64,
    pub enabled: bool,
    pub pinned: bool,
    /// Free-text grouping label for the Skills & Tools hub. "General" when the
    /// SKILL.md omits `category:` or the row predates the column.
    pub category: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClaudeSkillSummary {
    pub id: i64,
    pub name: String,
    pub description: String,
    pub source_path: String,
    pub enabled: bool,
    pub pinned: bool,
    /// Free-text grouping label for the Skills & Tools hub. "General" when the
    /// SKILL.md omits `category:` or the row predates the column.
    pub category: String,
}

/// Structured error carried inside `anyhow::Error`. The IPC layer downcasts
/// to recover `kind`; the frontend / agent loop branches on the kind tag and
/// shows `message` verbatim to the user.
#[derive(Debug)]
pub struct SkillError {
    pub kind: &'static str,
    pub message: String,
}

impl std::fmt::Display for SkillError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for SkillError {}

fn err(kind: &'static str, message: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(SkillError {
        kind,
        message: message.into(),
    })
}

/// Idempotently create the `claude_skills` table and its indexes. Called from
/// the v15 migration rung; safe to re-run against a schema that already has
/// them.
pub(crate) fn ensure_claude_skills_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS claude_skills (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            name               TEXT NOT NULL UNIQUE,
            description        TEXT NOT NULL,
            body_md            TEXT NOT NULL,
            allowed_tools_json TEXT,
            source_path        TEXT NOT NULL,
            imported_at        INTEGER NOT NULL,
            enabled            INTEGER NOT NULL DEFAULT 1,
            pinned             INTEGER NOT NULL DEFAULT 0,
            category           TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_claude_skills_enabled
            ON claude_skills(enabled);
         CREATE INDEX IF NOT EXISTS idx_claude_skills_pinned
            ON claude_skills(pinned);",
    )?;
    Ok(())
}

/// Forward-only, idempotent migration that adds the `category` column to an
/// existing `claude_skills` table. Guarded by a `column_exists` check (SQLite
/// has no `ADD COLUMN IF NOT EXISTS`) so re-running is safe; the column is
/// nullable, so old rows simply read back as NULL → `DEFAULT_CATEGORY`. Run
/// from the v31 ladder rung; safe to call against a schema that already has
/// the column (e.g. a fresh DB created by `ensure_claude_skills_tables`).
pub(crate) fn ensure_claude_skills_category_column(conn: &Connection) -> Result<()> {
    if !crate::history::column_exists(conn, "claude_skills", "category")? {
        conn.execute("ALTER TABLE claude_skills ADD COLUMN category TEXT", [])?;
    }
    Ok(())
}

/// Parsed `SKILL.md` payload: the YAML frontmatter (name, description,
/// optional allowed-tools) and the markdown body that follows the closing
/// fence.
#[derive(Debug, Clone)]
struct ParsedSkill {
    name: String,
    description: String,
    allowed_tools: Option<Vec<String>>,
    body_md: String,
    /// Parsed `category:` frontmatter, normalized to `DEFAULT_CATEGORY` when
    /// absent or blank.
    category: String,
}

/// State machine for the frontmatter walk. Easier to reason about than two
/// nested for-loops with `break` flags, and lets a single pass over
/// `split_inclusive('\n')` do both the fence detection and the body offset.
enum FrontmatterState {
    /// Haven't seen the opening `---` yet; skipping leading blanks.
    SeekOpen,
    /// Inside the YAML block; collecting lines until the closing `---`.
    InBlock,
    /// Closing fence consumed; body starts at the next byte.
    Done,
}

/// Parse a `SKILL.md` source: a YAML frontmatter block delimited by two
/// `---` fences on their own lines, followed by the markdown body.
///
/// Returns `SkillError { kind: "bad_skill_md" }` on any structural problem;
/// missing required keys are wrapped as the same kind so the IPC layer can
/// report a single error class to the UI.
fn parse_skill_md(source: &str) -> Result<ParsedSkill> {
    // Two-phase walk: (1) find the opening `---` fence (allowing leading
    // blank lines), (2) collect everything up to the next `---` as the YAML
    // frontmatter; the remainder is the body.
    //
    // We track byte offsets by hand because `str::lines()` strips the
    // trailing newline — we need to know where the fence ENDS in the source
    // to slice out the body. `split_inclusive('\n')` keeps each line's
    // terminator, so summing `line.len()` gives the exact byte offset.
    //
    // We also record the YAML block's byte range (`fm_start..fm_end`) so the
    // frontmatter can be sliced from the source directly rather than rebuilt
    // line-by-line into a growing String (low-severity optimization cleanup):
    // serde_yaml tolerates CRLF, so the per-line trim+push was redundant copy
    // work over offsets we already compute.
    let mut state = FrontmatterState::SeekOpen;
    let mut body_start: usize = 0;
    let mut fm_start: usize = 0;
    let mut fm_end: usize = 0;
    let mut cursor: usize = 0;
    // A byte order mark is not whitespace to `trim`, and no editor shows it.
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);

    for raw in source.split_inclusive('\n') {
        let trimmed = raw.trim_end_matches('\n').trim_end_matches('\r');
        cursor += raw.len();
        match state {
            FrontmatterState::SeekOpen => {
                if trimmed.trim().is_empty() {
                    continue;
                }
                if trimmed == "---" {
                    state = FrontmatterState::InBlock;
                    // YAML block begins at the byte after the opening fence.
                    fm_start = cursor;
                    continue;
                }
                return Err(err(
                    "bad_skill_md",
                    "first non-empty line of SKILL.md must be '---' (YAML frontmatter fence)",
                ));
            }
            FrontmatterState::InBlock => {
                if trimmed == "---" {
                    state = FrontmatterState::Done;
                    // YAML block ends at the start of the closing fence line
                    // (cursor was already advanced past it above).
                    fm_end = cursor - raw.len();
                    body_start = cursor;
                    break;
                }
            }
            FrontmatterState::Done => break,
        }
    }

    match state {
        FrontmatterState::SeekOpen => {
            return Err(err(
                "bad_skill_md",
                "SKILL.md is empty or contains no frontmatter",
            ));
        }
        FrontmatterState::InBlock => {
            return Err(err(
                "bad_skill_md",
                "YAML frontmatter is missing a closing '---' fence",
            ));
        }
        FrontmatterState::Done => {}
    }

    // Body = everything after the closing fence's newline. Strip a single
    // leading blank line so the body starts at the first content character
    // — preserves intentional blank lines beyond the first.
    let body_md = if body_start >= source.len() {
        String::new()
    } else {
        let rest = &source[body_start..];
        // Eat at most one leading "\n" or "\r\n" so a typical
        // "---\n\n# Heading\n" body starts at "# Heading".
        let rest = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
            .unwrap_or(rest);
        rest.to_string()
    };

    /// `allowed-tools` is written as a YAML list or on one line.
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum RawTools {
        List(Vec<String>),
        Line(String),
    }

    #[derive(serde::Deserialize)]
    struct RawFrontmatter {
        name: Option<String>,
        description: Option<String>,
        #[serde(rename = "allowed-tools")]
        allowed_tools: Option<RawTools>,
        category: Option<String>,
    }

    // Slice the YAML block straight from the source (offsets captured during
    // the walk); serde_yaml handles the CRLF line endings we left in place.
    if fm_end - fm_start > MAX_FRONTMATTER_BYTES {
        return Err(err(
            "bad_skill_md",
            format!("YAML frontmatter exceeds {MAX_FRONTMATTER_BYTES} bytes"),
        ));
    }
    let raw: RawFrontmatter = serde_yaml::from_str(&source[fm_start..fm_end])
        .map_err(|e| err("bad_skill_md", format!("YAML parse error: {e}")))?;

    let name = raw
        .name
        .ok_or_else(|| err("bad_skill_md", "missing required frontmatter key 'name'"))?;
    let description = raw.description.ok_or_else(|| {
        err(
            "bad_skill_md",
            "missing required frontmatter key 'description'",
        )
    })?;

    // Optional grouping label. Trim and fall back to the default so a blank
    // (`category: ""` or `category:   `) never persists as an empty bucket.
    let category = raw
        .category
        .map(|c| one_line(&c))
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| DEFAULT_CATEGORY.to_string());

    Ok(ParsedSkill {
        name,
        description: one_line(&description),
        allowed_tools: raw.allowed_tools.map(|t| match t {
            RawTools::List(tools) => tools,
            RawTools::Line(line) => split_tools(&line),
        }),
        body_md,
        category,
    })
}

/// Split a one-line tool list on commas and spaces. Those inside parentheses
/// belong to the entry: `Bash(git add:*)`.
fn split_tools(line: &str) -> Vec<String> {
    let mut depth = 0usize;
    line.split(|c: char| {
        match c {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ => {}
        }
        depth == 0 && (c == ',' || c.is_whitespace())
    })
    .filter(|t| !t.is_empty())
    .map(str::to_string)
    .collect()
}

fn validate_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(err("bad_name", "name must not be empty"));
    }
    if name.len() > MAX_NAME_LEN {
        return Err(err(
            "bad_name",
            format!("name exceeds {MAX_NAME_LEN} chars"),
        ));
    }
    if !NAME_RE.is_match(name) {
        return Err(err(
            "bad_name",
            "name must match [A-Za-z0-9_-]+ (no spaces, slashes, or punctuation)",
        ));
    }
    Ok(())
}

/// Collapse every run of whitespace, line breaks included, to one space.
fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Control, zero-width, bidi and other invisible characters: text that reads
/// differently to a person than to a model.
fn has_hidden_chars(s: &str) -> bool {
    s.chars().any(|c| {
        c.is_control()
            || matches!(c as u32,
                0x00AD | 0x034F | 0x061C | 0x115F | 0x1160 | 0x17B4 | 0x17B5
                | 0x180B..=0x180F | 0x200B..=0x200F | 0x202A..=0x202E
                | 0x2028..=0x2029 | 0x2060..=0x206F | 0x3164 | 0xFE00..=0xFE0F
                | 0xFEFF | 0xFFA0 | 0xE0000..=0xE007F | 0xE0100..=0xE01EF)
    })
}

fn validate_description(description: &str) -> Result<()> {
    if description.is_empty() {
        return Err(err("bad_description", "description must not be empty"));
    }
    if has_hidden_chars(description) {
        return Err(err(
            "bad_description",
            "description contains control, zero-width or text-direction characters",
        ));
    }
    if description.chars().count() > MAX_DESCRIPTION_LEN {
        return Err(err(
            "bad_description",
            format!("description exceeds {MAX_DESCRIPTION_LEN} chars"),
        ));
    }
    Ok(())
}

fn validate_body(body: &str) -> Result<()> {
    if body.len() > MAX_BODY_BYTES {
        return Err(err(
            "body_too_large",
            format!("body_md is {} bytes (max {MAX_BODY_BYTES})", body.len()),
        ));
    }
    Ok(())
}

fn validate_allowed_tools(tools: Option<&Vec<String>>) -> Result<()> {
    let Some(tools) = tools else { return Ok(()) };
    if tools.len() > MAX_ALLOWED_TOOLS {
        return Err(err(
            "bad_allowed_tools",
            format!("allowed-tools lists more than {MAX_ALLOWED_TOOLS} entries"),
        ));
    }
    if tools.iter().any(|t| t.len() > MAX_ALLOWED_TOOL_LEN) {
        return Err(err(
            "bad_allowed_tools",
            format!("an allowed-tools entry exceeds {MAX_ALLOWED_TOOL_LEN} chars"),
        ));
    }
    if tools.iter().any(|t| has_hidden_chars(t)) {
        return Err(err(
            "bad_allowed_tools",
            "an allowed-tools entry contains control, zero-width or text-direction characters: \
             write the tool's name again in SKILL.md",
        ));
    }
    Ok(())
}

fn validate_category(category: &str) -> Result<()> {
    // `category` is already normalized to a non-empty default by the parser;
    // the only bound left to enforce is length (chars; may contain spaces).
    if category.chars().count() > MAX_CATEGORY_LEN {
        return Err(err(
            "bad_category",
            format!("category exceeds {MAX_CATEGORY_LEN} chars"),
        ));
    }
    if has_hidden_chars(category) {
        return Err(err(
            "bad_category",
            "category contains control, zero-width or text-direction characters",
        ));
    }
    Ok(())
}

/// Optional checks an import must pass, set from the review step the user saw.
#[derive(Debug, Default, Clone)]
pub struct ImportExpectations {
    /// SHA-256 (hex) of the SKILL.md the user reviewed.
    pub content_sha256: Option<String>,
    /// Skill name the user meant to (re)import.
    pub name: Option<String>,
}

/// What the user reviews before an import: the parsed file and, when a skill
/// with that name exists, the stored copy it would replace.
#[derive(Debug, Clone, Serialize)]
pub struct SkillPreview {
    pub name: String,
    pub description: String,
    pub body_md: String,
    pub allowed_tools: Option<Vec<String>>,
    pub category: String,
    pub source_path: String,
    pub content_sha256: String,
    pub existing: Option<ClaudeSkillRow>,
}

fn sha256_hex(s: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(s.as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Read `<folder>/SKILL.md` safely: it must be a regular file directly inside
/// the folder (no symlink), no larger than `MAX_SKILL_MD_BYTES`, and is read
/// through a bounded reader so a special file cannot stream forever.
fn read_skill_source(folder: &Path) -> Result<(std::path::PathBuf, String)> {
    use std::io::Read;
    if !folder.exists() {
        anyhow::bail!("folder does not exist: {}", folder.display());
    }
    if !folder.is_dir() {
        anyhow::bail!("not a directory: {}", folder.display());
    }
    let canon = fs::canonicalize(folder)
        .with_context(|| format!("failed to canonicalize {}", folder.display()))?;
    let skill_md_path = canon.join("SKILL.md");
    let meta = match fs::symlink_metadata(&skill_md_path) {
        Ok(m) => m,
        Err(_) => anyhow::bail!("SKILL.md not found in {}", canon.display()),
    };
    if !meta.file_type().is_file() {
        return Err(err(
            "bad_skill_md",
            "SKILL.md must be a regular file inside the skill folder (not a link or device)",
        ));
    }
    if meta.len() > MAX_SKILL_MD_BYTES {
        return Err(err(
            "body_too_large",
            format!(
                "SKILL.md is {} bytes (max {MAX_SKILL_MD_BYTES})",
                meta.len()
            ),
        ));
    }
    // Opened without following any link and without blocking on a pipe, so a
    // file swapped in after the check above is refused rather than read.
    let file = crate::agent::safe_io::open_read(&skill_md_path)
        .with_context(|| format!("failed to open {}", skill_md_path.display()))?;
    let mut bytes = Vec::new();
    file.take(MAX_SKILL_MD_BYTES + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("failed to read {}", skill_md_path.display()))?;
    if bytes.len() as u64 > MAX_SKILL_MD_BYTES {
        return Err(err(
            "body_too_large",
            "SKILL.md grew past the size limit while reading",
        ));
    }
    let source =
        String::from_utf8(bytes).map_err(|_| err("bad_skill_md", "SKILL.md is not valid UTF-8"))?;
    Ok((canon, source))
}

fn parse_and_validate(source: &str) -> Result<ParsedSkill> {
    let parsed = parse_skill_md(source)?;
    validate_name(&parsed.name)?;
    validate_description(&parsed.description)?;
    validate_body(&parsed.body_md)?;
    validate_category(&parsed.category)?;
    validate_allowed_tools(parsed.allowed_tools.as_ref())?;
    Ok(parsed)
}

/// Parse a skill folder for review without writing anything.
pub fn preview_folder(folder: &Path) -> Result<SkillPreview> {
    let (canon, source) = read_skill_source(folder)?;
    let parsed = parse_and_validate(&source)?;
    let existing = get(&parsed.name)?;
    Ok(SkillPreview {
        name: parsed.name,
        description: parsed.description,
        body_md: parsed.body_md,
        allowed_tools: parsed.allowed_tools,
        category: parsed.category,
        source_path: canon.to_string_lossy().to_string(),
        content_sha256: sha256_hex(&source),
        existing,
    })
}

/// Import a Claude Skill from a folder on disk.
///
/// Steps:
///   1. canonicalize the folder path (rejects non-existent paths),
///   2. read `<folder>/SKILL.md`,
///   3. parse + validate the frontmatter and body,
///   4. INSERT a new row, or UPDATE in place if `overwrite=true` and a row
///      with the same `name` already exists.
///
/// On update, `enabled` and `pinned` are preserved — overwrite means "the
/// SKILL.md changed on disk", not "reset my preferences".
///
/// Errors:
///   * `bad_skill_md` — frontmatter or body parsing failed.
///   * `bad_name` / `bad_description` / `body_too_large` — validation.
///   * `name_collision` — a row already exists and `overwrite=false`.
///   * Any I/O error from the filesystem (folder not found, SKILL.md not
///     readable, etc.) propagates as a plain `anyhow::Error`.
pub fn import_from_folder(
    folder: &Path,
    overwrite: bool,
    expect: &ImportExpectations,
) -> Result<ClaudeSkillRow> {
    let prepared = prepare_import(folder, expect)?;
    let now = now_unix();
    // WS3: single-writer gate. The collision read + INSERT/UPDATE run on the
    // one serialized IMMEDIATE transaction; an early `Err` rolls it back.
    crate::history::with_write(|tx| write_import(tx, prepared, overwrite, now))
}

/// A SKILL.md that passed the read, parse, validation and review checks.
struct PreparedImport {
    parsed: ParsedSkill,
    allowed_tools_json: Option<String>,
    source_path: String,
}

fn prepare_import(folder: &Path, expect: &ImportExpectations) -> Result<PreparedImport> {
    let (canon, source) = read_skill_source(folder)?;
    let parsed = parse_and_validate(&source)?;
    if let Some(want) = expect.content_sha256.as_deref() {
        if !want.eq_ignore_ascii_case(&sha256_hex(&source)) {
            return Err(err(
                "changed_since_preview",
                "SKILL.md changed after it was reviewed; review it again before importing",
            ));
        }
    }
    if let Some(want) = expect.name.as_deref() {
        if want != parsed.name {
            return Err(err(
                "name_mismatch",
                format!(
                    "SKILL.md now names the skill '{}', not '{want}'; import it as a new skill instead",
                    parsed.name
                ),
            ));
        }
    }
    let allowed_tools_json = match &parsed.allowed_tools {
        Some(tools) => Some(
            serde_json::to_string(tools).context("failed to serialize allowed-tools to JSON")?,
        ),
        None => None,
    };
    Ok(PreparedImport {
        parsed,
        allowed_tools_json,
        source_path: canon.to_string_lossy().to_string(),
    })
}

/// Insert a new (disabled) row, or with `overwrite` update the row of the same
/// name in place, keeping the user's enabled and pinned toggles.
fn write_import(
    tx: &rusqlite::Transaction<'_>,
    prepared: PreparedImport,
    overwrite: bool,
    now: i64,
) -> Result<ClaudeSkillRow> {
    let PreparedImport {
        parsed,
        allowed_tools_json,
        source_path,
    } = prepared;
    let existing: Option<(i64, bool, bool)> = tx
        .query_row(
            "SELECT id, enabled, pinned FROM claude_skills WHERE name = ?1",
            params![parsed.name],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)? != 0,
                    r.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .ok();

    let (id, enabled, pinned) = match existing {
        None => {
            tx.execute(
                "INSERT INTO claude_skills
                    (name, description, body_md, allowed_tools_json,
                     source_path, imported_at, enabled, pinned, category)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7)",
                params![
                    parsed.name,
                    parsed.description,
                    parsed.body_md,
                    allowed_tools_json,
                    source_path,
                    now,
                    parsed.category,
                ],
            )?;
            // New skills start disabled until the user turns them on.
            (tx.last_insert_rowid(), false, false)
        }
        Some((existing_id, existing_enabled, existing_pinned)) => {
            if !overwrite {
                return Err(err(
                    "name_collision",
                    format!("claude skill '{}' already exists", parsed.name),
                ));
            }
            // `category` rides the SKILL.md on disk like `description`, so an
            // overwrite refreshes it.
            tx.execute(
                "UPDATE claude_skills
                 SET description = ?1,
                     body_md = ?2,
                     allowed_tools_json = ?3,
                     source_path = ?4,
                     imported_at = ?5,
                     category = ?6
                 WHERE id = ?7",
                params![
                    parsed.description,
                    parsed.body_md,
                    allowed_tools_json,
                    source_path,
                    now,
                    parsed.category,
                    existing_id,
                ],
            )?;
            (existing_id, existing_enabled, existing_pinned)
        }
    };

    Ok(ClaudeSkillRow {
        id,
        name: parsed.name,
        description: parsed.description,
        body_md: parsed.body_md,
        allowed_tools_json,
        source_path,
        imported_at: now,
        enabled,
        pinned,
        category: parsed.category,
    })
}

/// List skills as summaries (no `body_md`). Ordered by `name ASC` for stable
/// catalog output. When `enabled_only=true`, only rows with `enabled=1` are
/// returned — used by the agent loop's stub catalog.
pub fn list(enabled_only: bool) -> Result<Vec<ClaudeSkillSummary>> {
    let conn = get_db()?;
    // COALESCE so rows written before the `category` column existed (NULL) read
    // back as DEFAULT_CATEGORY rather than an empty bucket.
    let sql = if enabled_only {
        "SELECT id, name, description, source_path, enabled, pinned,
                COALESCE(category, 'General')
         FROM claude_skills WHERE enabled = 1 ORDER BY name ASC"
    } else {
        "SELECT id, name, description, source_path, enabled, pinned,
                COALESCE(category, 'General')
         FROM claude_skills ORDER BY name ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ClaudeSkillSummary {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                source_path: r.get(3)?,
                enabled: r.get::<_, i64>(4)? != 0,
                pinned: r.get::<_, i64>(5)? != 0,
                category: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Fetch a single skill by name. `Ok(None)` if not present — distinct from an
/// error.
pub fn get(name: &str) -> Result<Option<ClaudeSkillRow>> {
    let conn = get_db()?;
    let row = conn
        .query_row(
            "SELECT id, name, description, body_md, allowed_tools_json,
                    source_path, imported_at, enabled, pinned,
                    COALESCE(category, 'General')
             FROM claude_skills WHERE name = ?1",
            params![name],
            |r| {
                Ok(ClaudeSkillRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    body_md: r.get(3)?,
                    allowed_tools_json: r.get(4)?,
                    source_path: r.get(5)?,
                    imported_at: r.get(6)?,
                    enabled: r.get::<_, i64>(7)? != 0,
                    pinned: r.get::<_, i64>(8)? != 0,
                    category: r.get(9)?,
                })
            },
        )
        .ok();
    Ok(row)
}

/// Set the `enabled` toggle on a skill. Affects 0 rows if the name doesn't
/// exist — still returns Ok (idempotent semantics; the caller typically
/// reads the latest state right after).
pub fn set_enabled(name: &str, enabled: bool) -> Result<()> {
    // WS3: single-writer gate.
    crate::history::with_write(|tx| {
        tx.execute(
            "UPDATE claude_skills SET enabled = ?1 WHERE name = ?2",
            params![if enabled { 1 } else { 0 }, name],
        )?;
        Ok(())
    })
}

/// Set the `pinned` toggle on a skill. Same idempotent semantics as
/// `set_enabled`.
pub fn set_pinned(name: &str, pinned: bool) -> Result<()> {
    // WS3: single-writer gate.
    crate::history::with_write(|tx| {
        tx.execute(
            "UPDATE claude_skills SET pinned = ?1 WHERE name = ?2",
            params![if pinned { 1 } else { 0 }, name],
        )?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh in-memory SQLite with just the `claude_skills` schema —
    /// enough to test the table + indexes without spinning up the global
    /// pool. Use for migration / column-level assertions.
    fn fresh_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open mem db");
        ensure_claude_skills_tables(&conn).unwrap();
        conn
    }

    fn err_kind(e: &anyhow::Error) -> Option<&'static str> {
        e.downcast_ref::<SkillError>().map(|s| s.kind)
    }

    /// Run the same prepare + write steps as `import_from_folder` on a
    /// caller-owned connection so the tests don't touch the global pool.
    fn import_into(
        conn: &mut Connection,
        folder: &Path,
        overwrite: bool,
        now: i64,
    ) -> Result<ClaudeSkillRow> {
        let prepared = prepare_import(folder, &ImportExpectations::default())?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let row = write_import(&tx, prepared, overwrite, now)?;
        tx.commit()?;
        Ok(row)
    }

    /// Write a SKILL.md (with arbitrary content) into a fresh temp dir and
    /// return the path to that dir. Caller keeps the `TempDir` alive for the
    /// life of the test.
    fn write_skill(dir: &tempfile::TempDir, content: &str) {
        std::fs::write(dir.path().join("SKILL.md"), content).unwrap();
    }

    const HAPPY_PATH_SKILL: &str = "---\nname: my-skill\ndescription: \
        Does a thing\nallowed-tools:\n  - Read\n  - Write\n  - Bash\n---\n\n\
        # My Skill\n\nFull body here.\n";

    #[test]
    fn migration_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_claude_skills_tables(&conn).expect("first");
        ensure_claude_skills_tables(&conn).expect("second must not error");
        ensure_claude_skills_tables(&conn).expect("third must not error");
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master \
                 WHERE type='table' AND name='claude_skills'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "claude_skills table should exist exactly once");
        // Both indexes must exist exactly once.
        for idx in ["idx_claude_skills_enabled", "idx_claude_skills_pinned"] {
            let n: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1",
                    params![idx],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "{idx} should exist exactly once");
        }
    }

    #[test]
    fn parse_frontmatter_extracts_name_description() {
        let parsed = parse_skill_md(HAPPY_PATH_SKILL).unwrap();
        assert_eq!(parsed.name, "my-skill");
        assert_eq!(parsed.description, "Does a thing");
        assert_eq!(
            parsed.allowed_tools.as_deref(),
            Some(&["Read".to_string(), "Write".to_string(), "Bash".to_string()][..])
        );
        assert!(parsed.body_md.starts_with("# My Skill"));
        assert!(parsed.body_md.contains("Full body here."));
    }

    #[test]
    fn parse_frontmatter_flattens_multiline_description() {
        let src = "---\nname: x\ndescription: |\n  First line.\n\n  10. Do something else\ncategory: \"A\\nB\"\n---\n\nbody\n";
        let parsed = parse_skill_md(src).unwrap();
        assert_eq!(parsed.description, "First line. 10. Do something else");
        assert_eq!(parsed.category, "A B");
    }

    #[test]
    fn hidden_characters_in_description_or_category_are_refused() {
        for bad in ["safe\u{202E}txt", "a\u{200B}b", "bell\u{7}", "tag\u{E0041}"] {
            let e = validate_description(bad).unwrap_err();
            assert_eq!(err_kind(&e), Some("bad_description"), "{bad:?}");
            let e = validate_category(bad).unwrap_err();
            assert_eq!(err_kind(&e), Some("bad_category"), "{bad:?}");
        }
        assert!(validate_description("Extract PDF tables (fast)").is_ok());
        assert!(validate_category("Web & Research").is_ok());
    }

    #[test]
    fn parse_frontmatter_rejects_missing_dash_fence() {
        // No leading fence at all.
        let src = "name: foo\ndescription: bar\n---\n\nbody\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Opening fence but no closing fence.
        let src = "---\nname: foo\ndescription: bar\n\nbody without closing\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Empty file.
        let e = parse_skill_md("").unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Only blank lines.
        let e = parse_skill_md("\n\n   \n").unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
    }

    #[test]
    fn parse_frontmatter_rejects_missing_required_keys() {
        // Missing `name`.
        let src = "---\ndescription: only desc\n---\n\nbody\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Missing `description`.
        let src = "---\nname: only-name\n---\n\nbody\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Both missing — still one `bad_skill_md`, not two errors fused.
        let src = "---\n---\n\nbody\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
        // Bad YAML (unclosed list).
        let src = "---\nname: x\ndescription: d\nallowed-tools:\n  - [unclosed\n---\n\nbody\n";
        let e = parse_skill_md(src).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
    }

    #[test]
    fn allowed_tools_may_be_written_on_one_line() {
        let md = "---\nname: s\ndescription: d\nallowed-tools: Read, Grep Bash(git add:*, git log)\n---\nbody\n";
        assert_eq!(
            parse_skill_md(md).unwrap().allowed_tools.unwrap(),
            ["Read", "Grep", "Bash(git add:*, git log)"]
        );
    }

    #[test]
    fn a_byte_order_mark_and_crlf_endings_are_accepted() {
        let md = "\u{feff}---\r\nname: s\r\ndescription: d\r\n---\r\n\r\n# Heading\r\n";
        assert_eq!(parse_skill_md(md).unwrap().body_md, "# Heading\r\n");
    }

    #[test]
    fn description_length_is_counted_in_characters() {
        assert!(validate_description(&"\u{8a9e}".repeat(MAX_DESCRIPTION_LEN)).is_ok());
        assert!(validate_description(&"\u{8a9e}".repeat(MAX_DESCRIPTION_LEN + 1)).is_err());
    }

    #[test]
    fn parse_allowed_tools_serializes_to_json_array() {
        let parsed = parse_skill_md(HAPPY_PATH_SKILL).unwrap();
        let json = serde_json::to_string(&parsed.allowed_tools.unwrap()).unwrap();
        assert_eq!(json, r#"["Read","Write","Bash"]"#);
        // Missing allowed-tools must yield None (not an empty Vec).
        let src = "---\nname: x\ndescription: d\n---\n\nbody\n";
        let parsed = parse_skill_md(src).unwrap();
        assert!(parsed.allowed_tools.is_none());
    }

    #[test]
    fn parse_category_defaults_and_explicit() {
        // No category → DEFAULT_CATEGORY.
        let parsed = parse_skill_md(HAPPY_PATH_SKILL).unwrap();
        assert_eq!(parsed.category, DEFAULT_CATEGORY);
        // Explicit category survives.
        let src = "---\nname: x\ndescription: d\ncategory: Research\n---\n\nbody\n";
        let parsed = parse_skill_md(src).unwrap();
        assert_eq!(parsed.category, "Research");
        // Blank / whitespace-only category falls back to the default.
        let src = "---\nname: x\ndescription: d\ncategory: \"   \"\n---\n\nbody\n";
        let parsed = parse_skill_md(src).unwrap();
        assert_eq!(parsed.category, DEFAULT_CATEGORY);
    }

    #[test]
    fn category_migration_is_idempotent_and_persists() {
        // Simulate a REAL pre-category DB: create the table WITHOUT the column,
        // insert a row, then run the forward-only migration twice.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE claude_skills (
                id                 INTEGER PRIMARY KEY AUTOINCREMENT,
                name               TEXT NOT NULL UNIQUE,
                description        TEXT NOT NULL,
                body_md            TEXT NOT NULL,
                allowed_tools_json TEXT,
                source_path        TEXT NOT NULL,
                imported_at        INTEGER NOT NULL,
                enabled            INTEGER NOT NULL DEFAULT 1,
                pinned             INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO claude_skills
                (name, description, body_md, allowed_tools_json,
                 source_path, imported_at, enabled, pinned)
             VALUES ('old', 'd', '', NULL, '/x', 1, 1, 0)",
            [],
        )
        .unwrap();
        assert!(!crate::history::column_exists(&conn, "claude_skills", "category").unwrap());
        ensure_claude_skills_category_column(&conn).expect("first add");
        ensure_claude_skills_category_column(&conn).expect("second must be a no-op");
        assert!(crate::history::column_exists(&conn, "claude_skills", "category").unwrap());
        // The pre-existing row's category is NULL; the COALESCE-style read must
        // surface it as the default.
        let cat: String = conn
            .query_row(
                "SELECT COALESCE(category, 'General') FROM claude_skills WHERE name='old'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cat, DEFAULT_CATEGORY);
    }

    #[test]
    fn import_persists_category() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(
            &dir,
            "---\nname: cat-skill\ndescription: d\ncategory: Web\n---\n\nbody\n",
        );
        let row = import_into(&mut conn, dir.path(), false, 100).unwrap();
        assert_eq!(row.category, "Web");
        let stored: String = conn
            .query_row(
                "SELECT category FROM claude_skills WHERE name='cat-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "Web");
    }

    #[test]
    fn import_from_folder_validates_name_charset() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        // Space in name → bad_name.
        write_skill(&dir, "---\nname: bad name\ndescription: d\n---\n\nbody\n");
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_name"));
        // Slash → bad_name.
        write_skill(&dir, "---\nname: bad/name\ndescription: d\n---\n\nbody\n");
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_name"));
        // 65 chars → bad_name.
        let too_long = "a".repeat(65);
        write_skill(
            &dir,
            &format!("---\nname: {too_long}\ndescription: d\n---\n\nbody\n"),
        );
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_name"));
        // Description too long → bad_description.
        let too_long_desc = "d".repeat(513);
        write_skill(
            &dir,
            &format!("---\nname: ok\ndescription: {too_long_desc}\n---\n\nbody\n"),
        );
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_description"));
        // Happy path with the same temp dir succeeds.
        write_skill(&dir, HAPPY_PATH_SKILL);
        let row = import_into(&mut conn, dir.path(), false, 100).unwrap();
        assert_eq!(row.name, "my-skill");
    }

    #[test]
    fn import_from_folder_rejects_oversized_body() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        // Build a body just over 256 KiB.
        let huge = "x".repeat(MAX_BODY_BYTES + 1);
        let src = format!("---\nname: big\ndescription: d\n---\n\n{huge}\n");
        write_skill(&dir, &src);
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("body_too_large"));
    }

    #[test]
    fn import_from_folder_persists_canonical_source_path() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        let row = import_into(&mut conn, dir.path(), false, 100).unwrap();
        // The stored source_path must be the canonical form of the dir,
        // not the (possibly-symlinked or relative) input.
        let expected = std::fs::canonicalize(dir.path())
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert_eq!(row.source_path, expected);
        // And the row exists in the table at that path.
        let stored: String = conn
            .query_row(
                "SELECT source_path FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, expected);
    }

    #[test]
    fn name_collision_without_overwrite_errors() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        import_into(&mut conn, dir.path(), false, 100).unwrap();
        // A second import (same name) without overwrite must fail with
        // name_collision.
        let dir2 = tempfile::tempdir().unwrap();
        write_skill(&dir2, HAPPY_PATH_SKILL);
        let e = import_into(&mut conn, dir2.path(), false, 200).unwrap_err();
        assert_eq!(err_kind(&e), Some("name_collision"));
        // The original row is untouched — same source_path.
        let stored: String = conn
            .query_row(
                "SELECT source_path FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let expected_original = std::fs::canonicalize(dir.path())
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert_eq!(stored, expected_original);
    }

    #[test]
    fn name_collision_with_overwrite_preserves_enabled_and_pinned() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        import_into(&mut conn, dir.path(), false, 100).unwrap();
        // Flip both toggles on the live row.
        conn.execute(
            "UPDATE claude_skills SET enabled = 0, pinned = 1 WHERE name = 'my-skill'",
            [],
        )
        .unwrap();
        // Re-import with overwrite=true and a different description.
        let new_src = "---\nname: my-skill\ndescription: \
            Updated description\n---\n\n# New body\n";
        write_skill(&dir, new_src);
        let row = import_into(&mut conn, dir.path(), true, 200).unwrap();
        // The toggles survived the overwrite.
        assert!(!row.enabled, "enabled must be preserved across overwrite");
        assert!(row.pinned, "pinned must be preserved across overwrite");
        // The description / body / imported_at reflect the new file.
        let (desc, body, imported, enabled, pinned): (String, String, i64, i64, i64) = conn
            .query_row(
                "SELECT description, body_md, imported_at, enabled, pinned
                 FROM claude_skills WHERE name='my-skill'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(desc, "Updated description");
        assert!(body.contains("New body"));
        assert_eq!(imported, 200);
        assert_eq!(enabled, 0);
        assert_eq!(pinned, 1);
    }

    #[test]
    fn list_enabled_only_filters_correctly() {
        let conn = fresh_db();
        // Insert three rows directly (skipping import) so we can control
        // the enabled flag per row.
        let now = 100_i64;
        for (i, name) in ["alpha", "beta", "gamma"].iter().enumerate() {
            let enabled = if *name == "beta" { 0 } else { 1 };
            conn.execute(
                "INSERT INTO claude_skills
                    (name, description, body_md, allowed_tools_json,
                     source_path, imported_at, enabled, pinned)
                 VALUES (?1, ?2, '', NULL, '/x', ?3, ?4, 0)",
                params![name, format!("desc-{i}"), now, enabled],
            )
            .unwrap();
        }
        // enabled_only=false → all three, sorted by name.
        let mut stmt = conn
            .prepare("SELECT name FROM claude_skills ORDER BY name ASC")
            .unwrap();
        let all: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(all, vec!["alpha", "beta", "gamma"]);
        // enabled_only=true → no beta.
        let mut stmt = conn
            .prepare("SELECT name FROM claude_skills WHERE enabled = 1 ORDER BY name ASC")
            .unwrap();
        let on: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(on, vec!["alpha", "gamma"]);
    }

    #[test]
    fn get_returns_none_for_missing() {
        let conn = fresh_db();
        // Mirror `get` directly so the test stays pool-free.
        let row: Option<(i64,)> = conn
            .query_row(
                "SELECT id FROM claude_skills WHERE name = 'nope'",
                [],
                |r| Ok((r.get(0)?,)),
            )
            .ok();
        assert!(row.is_none());
    }

    #[test]
    fn set_enabled_toggles() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        import_into(&mut conn, dir.path(), false, 100).unwrap();
        // A fresh import starts disabled until the user turns it on.
        let v: i64 = conn
            .query_row(
                "SELECT enabled FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 0);
        // Flip off.
        conn.execute(
            "UPDATE claude_skills SET enabled = 0 WHERE name = 'my-skill'",
            [],
        )
        .unwrap();
        let v: i64 = conn
            .query_row(
                "SELECT enabled FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 0);
        // Flip back on.
        conn.execute(
            "UPDATE claude_skills SET enabled = 1 WHERE name = 'my-skill'",
            [],
        )
        .unwrap();
        let v: i64 = conn
            .query_row(
                "SELECT enabled FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 1);
        // Toggling a missing row is a no-op (zero rows changed).
        let changed = conn
            .execute(
                "UPDATE claude_skills SET enabled = 0 WHERE name = 'missing'",
                [],
            )
            .unwrap();
        assert_eq!(changed, 0);
    }

    #[test]
    fn set_pinned_toggles() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        import_into(&mut conn, dir.path(), false, 100).unwrap();
        // Default is pinned=0.
        let v: i64 = conn
            .query_row(
                "SELECT pinned FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 0);
        conn.execute(
            "UPDATE claude_skills SET pinned = 1 WHERE name = 'my-skill'",
            [],
        )
        .unwrap();
        let v: i64 = conn
            .query_row(
                "SELECT pinned FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 1);
        conn.execute(
            "UPDATE claude_skills SET pinned = 0 WHERE name = 'my-skill'",
            [],
        )
        .unwrap();
        let v: i64 = conn
            .query_row(
                "SELECT pinned FROM claude_skills WHERE name='my-skill'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, 0);
    }

    #[test]
    fn delete_removes_row() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        import_into(&mut conn, dir.path(), false, 100).unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM claude_skills", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        conn.execute("DELETE FROM claude_skills WHERE name = 'my-skill'", [])
            .unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM claude_skills", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
        // Deleting an already-missing row is a no-op.
        let changed = conn
            .execute("DELETE FROM claude_skills WHERE name = 'missing'", [])
            .unwrap();
        assert_eq!(changed, 0);
    }

    #[test]
    fn list_pinned_bodies_only_returns_pinned() {
        let conn = fresh_db();
        // Three skills: one pinned+enabled, one pinned+disabled, one
        // unpinned+enabled. Only the first should appear in the output.
        for (name, body, pinned, enabled) in [
            ("alpha", "alpha body", 1, 1),
            ("beta", "beta body", 1, 0),
            ("gamma", "gamma body", 0, 1),
        ] {
            conn.execute(
                "INSERT INTO claude_skills
                    (name, description, body_md, allowed_tools_json,
                     source_path, imported_at, enabled, pinned)
                 VALUES (?1, 'd', ?2, NULL, '/x', 100, ?3, ?4)",
                params![name, body, enabled, pinned],
            )
            .unwrap();
        }
        let mut stmt = conn
            .prepare(
                "SELECT name, body_md FROM claude_skills
                 WHERE pinned = 1 AND enabled = 1 ORDER BY name ASC",
            )
            .unwrap();
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(rows, vec![("alpha".to_string(), "alpha body".to_string())]);
    }

    #[test]
    fn rejects_symlinked_skill_md() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("target.md"), HAPPY_PATH_SKILL).unwrap();
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("target.md"),
            dir.path().join("SKILL.md"),
        )
        .unwrap();
        let mut conn = fresh_db();
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));
    }

    #[test]
    fn rejects_oversized_file_before_parsing() {
        let dir = tempfile::tempdir().unwrap();
        let huge = "x".repeat(MAX_SKILL_MD_BYTES as usize + 10);
        write_skill(&dir, &format!("---\nname: a\ndescription: d\n---\n{huge}"));
        let e = read_skill_source(dir.path()).unwrap_err();
        assert_eq!(err_kind(&e), Some("body_too_large"));
    }

    #[test]
    fn rejects_large_frontmatter_and_alias_lists() {
        let mut conn = fresh_db();
        let dir = tempfile::tempdir().unwrap();
        let anchor = "y".repeat(MAX_FRONTMATTER_BYTES);
        write_skill(
            &dir,
            &format!(
                "---\nname: &a \"{anchor}\"\ndescription: d\nallowed-tools: [*a, *a, *a]\n---\nbody\n"
            ),
        );
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_skill_md"));

        let many: Vec<String> = (0..=MAX_ALLOWED_TOOLS).map(|i| format!("t{i}")).collect();
        write_skill(
            &dir,
            &format!(
                "---\nname: ok\ndescription: d\nallowed-tools: [{}]\n---\nbody\n",
                many.join(", ")
            ),
        );
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_allowed_tools"));

        write_skill(
            &dir,
            "---\nname: ok\ndescription: d\nallowed-tools: [Read, \"Bash\u{e0041}\"]\n---\nbody\n",
        );
        let e = import_into(&mut conn, dir.path(), false, 100).unwrap_err();
        assert_eq!(err_kind(&e), Some("bad_allowed_tools"));
    }

    #[test]
    fn import_checks_reviewed_content_and_name() {
        let dir = tempfile::tempdir().unwrap();
        write_skill(&dir, HAPPY_PATH_SKILL);
        let reviewed = sha256_hex(HAPPY_PATH_SKILL);
        // Matching hash and name pass the review checks.
        let ok = prepare_import(
            dir.path(),
            &ImportExpectations {
                content_sha256: Some(reviewed.clone()),
                name: Some("my-skill".into()),
            },
        );
        assert!(ok.is_ok());
        // The file changed after review.
        write_skill(&dir, &HAPPY_PATH_SKILL.replace("Full body", "Other body"));
        let e = prepare_import(
            dir.path(),
            &ImportExpectations {
                content_sha256: Some(reviewed),
                name: None,
            },
        )
        .err()
        .unwrap();
        assert_eq!(err_kind(&e), Some("changed_since_preview"));
        // Re-import of one skill whose file now names another.
        let e = prepare_import(
            dir.path(),
            &ImportExpectations {
                content_sha256: None,
                name: Some("other-skill".into()),
            },
        )
        .err()
        .unwrap();
        assert_eq!(err_kind(&e), Some("name_mismatch"));
    }
}
