//! Indexing a folder into a corpus.
//!
//! The new chunks are written beside the old ones, above an id watermark, and
//! one final transaction drops the old generation and publishes the new one.
//! An ingest that is interrupted before that leaves the old corpus whole; the
//! next one removes what it left behind.

use rusqlite::Connection;

use super::*;

/// Files wait here until there are about [`FLUSH_CHUNKS`] chunks to embed, so
/// many small files share one round-trip to the embedder instead of taking one
/// each.
struct PendingFile {
    file: Fingerprint,
    chunks: Vec<Chunk>,
}

/// Start, end and text.
type Chunk = (usize, usize, String);

const FLUSH_CHUNKS: usize = 1024;

/// What tells a changed file from one already indexed.
struct Fingerprint {
    /// Relative to the root.
    path: String,
    /// 0 when the file system gives none: such a file is always read again.
    mtime_ms: i64,
    size: i64,
}

/// The corpus as this ingest found it.
struct Corpus {
    id: i64,
    /// Chunks up to this id are the old generation's.
    watermark: i64,
    embedder: crate::embedder::Embedder,
    /// The old vectors came from another embedder, so nothing carries over.
    embedder_changed: bool,
}

/// The new generation while it is being written.
struct Generation<'a> {
    root: &'a Path,
    corpus: Corpus,
    pending: Vec<PendingFile>,
    /// Files with chunks in this generation.
    indexed: Vec<Fingerprint>,
    /// Files that give nothing until they change. They are remembered too, so
    /// they are not processed again every time.
    barren: Vec<Fingerprint>,
    chunks_created: usize,
    total_bytes: u64,
}

pub(super) fn ingest_with(opts: IngestOpts, rule: RootRule) -> Result<IngestReport> {
    validate_name(&opts.name)?;
    // Held to the end: two ingests of one corpus run one after the other, those
    // of different corpora side by side.
    let ingest_lock = ingest_lock_for(&opts.name);
    let _guard = ingest_lock.lock();
    let root = PathBuf::from(&opts.root);
    if !root.is_dir() {
        anyhow::bail!("root '{}' is not a directory", opts.root);
    }
    let rule = rule_for_request(&opts.name, &root, rule)?;
    let root = checked_root(&root, rule)?;
    let filter = opts
        .glob
        .as_deref()
        .map(str::trim)
        .filter(|g| !g.is_empty());
    let matcher = filter
        .map(|g| globset::Glob::new(g).with_context(|| format!("invalid glob '{g}'")))
        .transpose()?
        .map(|g| g.compile_matcher());

    let started = std::time::Instant::now();
    // An unreadable folder must not read as an empty one: that would replace
    // the corpus with nothing.
    std::fs::read_dir(&root)
        .with_context(|| format!("cannot read the folder '{}'", root.display()))?;
    let mut files: Vec<PathBuf> = Vec::new();
    walk_files(&root, matcher.as_ref(), &mut files);

    let mut new = Generation {
        corpus: open_corpus(&opts.name, &root)?,
        root: &root,
        pending: Vec::new(),
        indexed: Vec::new(),
        barren: Vec::new(),
        chunks_created: 0,
        total_bytes: 0,
    };
    let conn = get_db()?;
    for file in &files {
        if new.chunks_created >= MAX_CHUNKS_PER_INGEST {
            break;
        }
        new.add(&conn, file)?;
    }
    new.flush()?;
    new.publish(filter)?;

    Ok(IngestReport {
        corpus_id: new.corpus.id,
        files_seen: files.len(),
        files_indexed: new.indexed.len(),
        chunks_created: new.chunks_created,
        total_bytes: new.total_bytes,
        duration_ms: started.elapsed().as_millis(),
    })
}

/// Create the corpus, or get it ready for a new generation: remove what an
/// interrupted ingest left, and choose its embedder.
fn open_corpus(name: &str, root: &Path) -> Result<Corpus> {
    use crate::embedder::Embedder;
    let detected = Embedder::detect();
    let now = now_unix();
    let corpus = crate::history::with_write(|tx| {
        tx.execute(
            "INSERT INTO rag_corpora (name, root_path, chunk_count, created_at, updated_at)
             VALUES (?1, ?2, 0, ?3, ?3)
             ON CONFLICT(name) DO UPDATE SET root_path = excluded.root_path, updated_at = ?3",
            params![name, root.to_string_lossy(), now],
        )?;
        let (id, committed): (i64, Option<i64>) = tx.query_row(
            "SELECT id, committed_max_id FROM rag_corpora WHERE name = ?1",
            params![name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        match committed {
            // Chunks above the last published generation belong to an ingest
            // that never finished.
            Some(c) => {
                let n = drop_unpublished_chunks(tx, id, c)?;
                if n > 0 {
                    crate::diagnostics::info(
                        "rag-ingest",
                        &format!("removed {n} chunk(s) left by an interrupted ingest"),
                    );
                }
            }
            // Unknown (the corpus is older than the marker): its fingerprints
            // cannot be trusted to match its chunks, so read every file once.
            None => {
                tx.execute("DELETE FROM rag_files WHERE corpus_id = ?1", params![id])?;
            }
        }
        // Ids only grow, so every chunk inserted from here on is above this,
        // also when another corpus is indexed at the same time.
        let watermark: i64 =
            tx.query_row("SELECT COALESCE(MAX(id), 0) FROM rag_chunks", [], |r| {
                r.get(0)
            })?;
        let stored: String = tx
            .query_row(
                "SELECT embedder FROM rag_corpora WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| crate::embedder::HASHED_ID.to_string());
        // A corpus built with Ollama's embedder keeps it when Ollama is only
        // slow to answer: embedding then works or fails loudly, instead of
        // quietly rebuilding a good corpus with the weaker one.
        let embedder = if stored == crate::embedder::OLLAMA_MODEL && detected == Embedder::Hashed {
            Embedder::Ollama
        } else {
            detected.clone()
        };
        let embedder_changed = stored != embedder.id();
        if embedder_changed {
            // Old fingerprints would carry old vectors over.
            tx.execute("DELETE FROM rag_files WHERE corpus_id = ?1", params![id])?;
            // The shared vector index has the old length. It is made again on
            // the first insert, and filled from the stored vectors on publish.
            crate::history::vec_drop_table(tx, crate::history::VEC_RAG_CHUNKS);
            crate::diagnostics::info(
                "rag-ingest",
                &format!(
                    "embedder changed {stored} -> {} — full re-embed",
                    embedder.id()
                ),
            );
        }
        Ok(Corpus {
            id,
            watermark,
            embedder,
            embedder_changed,
        })
    })?;
    // The next search asks the new index for its length.
    if corpus.embedder_changed {
        reset_vec_rag_dim_memo();
    }
    Ok(corpus)
}

/// What reading a file for its text gave.
enum FileText {
    Text(String),
    /// Not readable as text until it changes.
    Never,
    /// Not readable this time.
    NotNow,
}

/// The text of `file`. A link swapped in since the walk is refused, not
/// followed.
fn text_of(file: &Path) -> FileText {
    let skipped = |what: &str, e: &dyn std::fmt::Display| {
        crate::diagnostics::info(
            "rag-ingest",
            &format!("skipping {what} {} ({e})", file.display()),
        );
    };
    let bytes = crate::agent::safe_io::read(file, MAX_FILE_BYTES as usize);
    let is_pdf = file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !is_pdf {
        return match bytes.and_then(|b| String::from_utf8(b).map_err(std::io::Error::other)) {
            Ok(t) => FileText::Text(t),
            Err(e) => {
                skipped("non-utf8/unreadable", &e);
                match e.kind() {
                    std::io::ErrorKind::InvalidData => FileText::Never,
                    _ => FileText::NotNow,
                }
            }
        };
    }
    // Parsed in the limited child process (see parse_helper).
    let parsed = bytes
        .map_err(|e| ParseError::Unavailable(e.to_string()))
        .and_then(|bytes| parse_helper::parse_blocking(Job::PdfText, bytes));
    match parsed {
        Ok(p) => {
            // As much text as a source file may have, so one giant PDF does not
            // fill the corpus.
            let mut t = p.into_text();
            if t.len() > MAX_FILE_BYTES as usize {
                let mut cut = MAX_FILE_BYTES as usize;
                while !t.is_char_boundary(cut) {
                    cut -= 1;
                }
                t.truncate(cut);
            }
            FileText::Text(t)
        }
        Err(e) => {
            skipped("unreadable pdf", &e);
            match e {
                ParseError::Unavailable(_) => FileText::NotNow,
                _ => FileText::Never,
            }
        }
    }
}

/// The chunks of `text`, without the ones that carry prompt-injection markers.
/// Search checks what it returns once more.
fn clean_chunks(path: &str, text: &str) -> Vec<Chunk> {
    let mut chunks = chunk_text(text);
    chunks.retain(|(start, end, chunk)| {
        let (_, hits) = crate::agent::injection_scan::scan_and_wrap(chunk);
        if hits > 0 {
            crate::diagnostics::warn_with(
                "rag-ingest",
                "skipped chunk with injection markers",
                serde_json::json!({ "path": path, "start": start, "end": end, "hits": hits }),
            );
        }
        hits == 0
    });
    chunks
}

impl Generation<'_> {
    fn pending_chunks(&self) -> usize {
        self.pending.iter().map(|f| f.chunks.len()).sum()
    }

    /// Take one file in: its old chunks when it has not changed, else its text.
    fn add(&mut self, conn: &Connection, file: &Path) -> Result<()> {
        // A project in the home folder still holds ~/.ssh, ~/.aws, .env files
        // and the like, which never enter a corpus.
        if refuses_file(self.root, file) {
            return Ok(());
        }
        let meta = match std::fs::metadata(file) {
            Ok(m) => m,
            Err(e) => {
                crate::diagnostics::warn_with(
                    "rag-ingest",
                    &format!("stat failed, skipping {}", file.display()),
                    serde_json::json!({ "path": file.display().to_string(), "error": e.to_string() }),
                );
                return Ok(());
            }
        };
        if meta.len() > MAX_FILE_BYTES {
            return Ok(());
        }
        let print = Fingerprint {
            path: file
                .strip_prefix(self.root)
                .unwrap_or(file)
                .to_string_lossy()
                .into_owned(),
            mtime_ms: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
            size: meta.len() as i64,
        };
        if self.is_unchanged(conn, &print)? {
            return self.carry_over(print);
        }
        let text = match text_of(file) {
            FileText::Text(t) => t,
            FileText::Never => {
                self.barren.push(print);
                return Ok(());
            }
            FileText::NotNow => return Ok(()),
        };
        self.total_bytes += text.len() as u64;
        let mut chunks = clean_chunks(&print.path, &text);
        if chunks.is_empty() {
            self.barren.push(print);
            return Ok(());
        }
        let taken = self.chunks_created + self.pending_chunks();
        chunks.truncate(MAX_CHUNKS_PER_INGEST.saturating_sub(taken));
        if chunks.is_empty() {
            return Ok(());
        }
        self.pending.push(PendingFile {
            file: print,
            chunks,
        });
        if self.pending_chunks() >= FLUSH_CHUNKS {
            self.flush()?;
        }
        Ok(())
    }

    /// Whether the last ingest read this very file, with the same embedder.
    fn is_unchanged(&self, conn: &Connection, f: &Fingerprint) -> Result<bool> {
        if f.mtime_ms == 0 || self.corpus.embedder_changed {
            return Ok(false);
        }
        let known = conn
            .query_row(
                "SELECT 1 FROM rag_files
                 WHERE corpus_id = ?1 AND path = ?2 AND mtime_ms = ?3 AND size = ?4",
                params![self.corpus.id, f.path, f.mtime_ms, f.size],
                |_| Ok(()),
            )
            .optional()?;
        Ok(known.is_some())
    }

    /// Copy an unchanged file's old chunks into this generation: nothing is
    /// read, cut or embedded. The copies get ids above the watermark, so they
    /// stay when the old ones go.
    fn carry_over(&mut self, f: Fingerprint) -> Result<()> {
        let Corpus { id, watermark, .. } = self.corpus;
        let remaining = (MAX_CHUNKS_PER_INGEST - self.chunks_created) as i64;
        let copied = crate::history::with_write(|tx| {
            let n = tx.execute(
                "INSERT INTO rag_chunks (corpus_id, path, start_byte, end_byte, text, embedding)
                 SELECT corpus_id, path, start_byte, end_byte, text, embedding
                 FROM rag_chunks
                 WHERE corpus_id = ?1 AND path = ?2 AND id <= ?3
                 ORDER BY id LIMIT ?4",
                params![id, f.path, watermark, remaining],
            )?;
            // Both search indexes follow in the same transaction.
            crate::history::vec_backfill_rag_above(tx, id, &f.path, watermark);
            fts_backfill_above(tx, id, &f.path, watermark);
            Ok(n)
        })?;
        if copied == 0 {
            // Known to give nothing, and still the same file.
            self.barren.push(f);
            return Ok(());
        }
        self.chunks_created += copied;
        self.total_bytes += f.size as u64;
        self.indexed.push(f);
        Ok(())
    }

    /// Embed the waiting files' chunks in one call and store them, one
    /// transaction per file. The call may go over the network, so it is made
    /// before anything is locked for writing.
    fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let texts: Vec<&str> = self
            .pending
            .iter()
            .flat_map(|f| f.chunks.iter().map(|c| c.2.as_str()))
            .collect();
        let embedder = &self.corpus.embedder;
        let vectors = embedder
            .embed_batch(&texts)
            .with_context(|| format!("embedding failed via {}", embedder.id()))?;
        let mut vectors = vectors.iter();
        for f in std::mem::take(&mut self.pending) {
            crate::history::with_write(|tx| {
                let mut stmt = tx.prepare(
                    "INSERT INTO rag_chunks (corpus_id, path, start_byte, end_byte, text, embedding)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )?;
                for (start, end, text) in &f.chunks {
                    let vector = vectors
                        .next()
                        .context("the embedder returned too few vectors")?;
                    let blob = vec_to_blob(vector);
                    stmt.execute(params![
                        self.corpus.id,
                        f.file.path,
                        *start as i64,
                        *end as i64,
                        text,
                        &blob,
                    ])?;
                    // Both search indexes follow in the same transaction. When
                    // one can't be written, the stored chunk still counts and
                    // search does without that index.
                    let chunk_id = tx.last_insert_rowid();
                    crate::history::vec_insert_rag_chunk(tx, chunk_id, vector, &blob);
                    fts_insert_chunk(tx, chunk_id, text);
                }
                Ok(())
            })?;
            self.chunks_created += f.chunks.len();
            self.indexed.push(f.file);
        }
        Ok(())
    }

    /// Replace the old generation with this one, in one transaction.
    fn publish(&self, filter: Option<&str>) -> Result<()> {
        let Corpus { id, watermark, .. } = self.corpus;
        crate::history::with_write(|tx| {
            // The search indexes need the old rows to find their own entries,
            // so they go first.
            crate::history::vec_delete_rag_old_generation(tx, id, watermark);
            fts_delete_old_generation(tx, id, watermark);
            tx.execute(
                "DELETE FROM rag_chunks WHERE corpus_id = ?1 AND id <= ?2",
                params![id, watermark],
            )?;
            let mut remember = tx.prepare(
                "INSERT INTO rag_files (corpus_id, path, mtime_ms, size) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(corpus_id, path) DO UPDATE SET
                   mtime_ms = excluded.mtime_ms, size = excluded.size",
            )?;
            for f in &self.indexed {
                remember.execute(params![id, f.path, f.mtime_ms, f.size])?;
            }
            tx.execute(
                "UPDATE rag_corpora SET chunk_count = ?1, updated_at = ?2, embedder = ?4,
                    filter_glob = ?5, filter_known = 1,
                    committed_max_id = (SELECT COALESCE(MAX(id), 0) FROM rag_chunks WHERE corpus_id = ?3)
                 WHERE id = ?3",
                params![
                    self.chunks_created as i64,
                    now_unix(),
                    id,
                    self.corpus.embedder.id(),
                    filter
                ],
            )?;
            // Forget files that gave no chunks this time (deleted, renamed, now
            // skipped), so one that comes back is not taken for unchanged.
            tx.execute(
                "DELETE FROM rag_files WHERE corpus_id = ?1 AND path NOT IN (
                    SELECT DISTINCT path FROM rag_chunks WHERE corpus_id = ?1
                 )",
                params![id],
            )?;
            for f in self.barren.iter().filter(|f| f.mtime_ms > 0) {
                remember.execute(params![id, f.path, f.mtime_ms, f.size])?;
            }
            // The index made anew for another embedder also takes in the other
            // corpora whose vectors have its length.
            if self.corpus.embedder_changed {
                crate::history::vec_backfill_rag_all_matching_dim(tx);
            }
            Ok(())
        })
    }
}
