use serde::Serialize;

use super::fs::{
    chosen_root, err_string, search_files, validate_for_read, SearchResult, ToolError,
    MAX_READ_BYTES,
};
use super::injection_scan;
use crate::parse_helper::{self, Job};

/* ── find_definition / find_references ───────────────────────────────────── */

pub async fn find_definition(symbol: String, path: Option<String>) -> Result<SearchResult, String> {
    if symbol.is_empty() || symbol.len() > 128 {
        return Err(err_string(ToolError::invalid("symbol length invalid")));
    }
    // Word-boundary literal escape (no regex metachars in symbol — basic guard).
    if !symbol
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(err_string(ToolError::invalid(
            "symbol must be [A-Za-z0-9_]+",
        )));
    }
    let root = match path {
        Some(p) => p,
        None => chosen_root()
            .map_err(|e| err_string(ToolError::invalid(e)))?
            .ok_or_else(|| err_string(ToolError::invalid("no workspace root set; pass path")))?
            .to_string_lossy()
            .into_owned(),
    };
    // Heuristic definition patterns across common languages.
    let pat = format!(
        r"(\bfn\s+{s}\b|\bdef\s+{s}\b|\bfunction\s+{s}\b|\bclass\s+{s}\b|\bstruct\s+{s}\b|\benum\s+{s}\b|\btrait\s+{s}\b|\binterface\s+{s}\b|\btype\s+{s}\b|\bconst\s+{s}\b|\blet\s+{s}\b|\bvar\s+{s}\b|\bpub\s+(struct|enum|fn|trait|type|const|static)\s+{s}\b)",
        s = regex::escape(&symbol),
    );
    search_files(root, pat, None, Some(true), None).await
}

pub async fn find_references(symbol: String, path: Option<String>) -> Result<SearchResult, String> {
    if symbol.is_empty() || symbol.len() > 128 {
        return Err(err_string(ToolError::invalid("symbol length invalid")));
    }
    if !symbol
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(err_string(ToolError::invalid(
            "symbol must be [A-Za-z0-9_]+",
        )));
    }
    let root = match path {
        Some(p) => p,
        None => chosen_root()
            .map_err(|e| err_string(ToolError::invalid(e)))?
            .ok_or_else(|| err_string(ToolError::invalid("no workspace root set; pass path")))?
            .to_string_lossy()
            .into_owned(),
    };
    let pat = format!(r"\b{}\b", regex::escape(&symbol));
    search_files(root, pat, None, Some(true), None).await
}

/* ── PDF text extraction ─────────────────────────────────────────────────── */

#[derive(Serialize)]
pub struct PdfResult {
    pub content: String,
    pub bytes_read: u64,
    pub total_bytes: u64,
    pub truncated: bool,
}

pub async fn read_pdf(path: String, limit: Option<u64>) -> Result<PdfResult, String> {
    let resolved = validate_for_read(&path).map_err(err_string)?;
    // Bounds the file itself, read without following links. What it inflates
    // to, and how deep it nests, is bounded by the parser child (see
    // parse_helper).
    const MAX_PDF_BYTES: usize = 32 * 1024 * 1024;
    let bytes = super::safe_io::read_async(&resolved, MAX_PDF_BYTES)
        .await
        .map_err(|e| err_string(super::fs::classify_io(&e)))?;
    if bytes.len() > MAX_PDF_BYTES {
        return Err(err_string(ToolError::invalid(format!(
            "PDF too large to extract (cap {MAX_PDF_BYTES} bytes)"
        ))));
    }
    let total = bytes.len() as u64;
    let parsed = parse_helper::parse(Job::PdfText, bytes)
        .await
        .map_err(|e| err_string(ToolError::invalid(format!("pdf extract failed: {e}"))))?;
    let full_len = parsed.total_len;
    let mut content = parsed.into_text();
    let cap = limit.unwrap_or(MAX_READ_BYTES as u64) as usize;
    if content.len() > cap {
        // Cut on a character boundary.
        let mut boundary = cap;
        while !content.is_char_boundary(boundary) {
            boundary -= 1;
        }
        content.truncate(boundary);
    }
    let bytes_read = content.len() as u64;
    let truncated = bytes_read < full_len;
    if truncated {
        content.push_str(&format!(
            "\n[... truncated — full text is {full_len} bytes]"
        ));
    }
    // PDFs are often pulled from the web or user-shared sources — scan the
    // extracted text for prompt-injection patterns before handing it back
    // to the agent.
    let (content, _n) = injection_scan::scan_and_wrap(&content);
    Ok(PdfResult {
        content,
        bytes_read,
        total_bytes: total,
        truncated,
    })
}
