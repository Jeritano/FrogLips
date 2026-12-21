//! In-memory undo stack for agent file edits. Whenever `write_file`,
//! `edit_file`, or `multi_edit` is about to modify a file inside the
//! workspace, the prior contents are pushed onto a bounded LIFO. The
//! `agent_undo` IPC pops the most recent entry and writes the bytes back
//! to disk.
//!
//! This is **not** a general version-control system. It's a per-session
//! safety net: caps the stack at `MAX_ENTRIES`, drops on app restart, and
//! holds entries as raw `Vec<u8>` so the model can experiment without
//! losing a working file to a bad edit.
//!
//! Pre-existing files only — `write_file` against a brand-new path pushes
//! an `Absent` marker so undo restores the "file didn't exist" state by
//! deleting it. A deleted folder is one entry holding its subfolders and
//! files, so one undo recreates the whole folder where it was. A move is one
//! entry too: undo moves the entry back and puts back what the move replaced.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ENTRIES: usize = 50;
const MAX_PER_ENTRY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
/// Most bytes of file contents one folder snapshot holds.
const MAX_FOLDER_BYTES: usize = 32 * 1024 * 1024;
/// Most entries (files and subfolders) one folder snapshot holds.
const MAX_FOLDER_ENTRIES: usize = 1000;
/// Most bytes the whole stack holds; the oldest entries are dropped first.
const MAX_STACK_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone)]
enum PriorState {
    Bytes(Vec<u8>),
    Absent,
    /// A folder that was deleted, recreated as a whole by undo.
    Folder(FolderSnapshot),
    /// An entry moved here, which undo moves back.
    Moved(Move),
}

/// A move from `from` to the entry's path.
#[derive(Clone)]
struct Move {
    from: PathBuf,
    /// Canonical parent of `from` when the move happened.
    from_parent: Option<PathBuf>,
    /// Device and inode of what was moved; undo moves back only that entry.
    id: (u64, u64),
    replaced: Replaced,
}

/// What a move put its entry over.
#[derive(Clone)]
pub(crate) enum Replaced {
    Nothing,
    File {
        bytes: Vec<u8>,
        mode: u32,
    },
    /// An empty folder (the only folder a move can replace).
    EmptyDir {
        mode: u32,
    },
    /// Something undo cannot put back, and why.
    Lost(String),
}

impl Replaced {
    /// Read what `to` (the entry at canonical `path`) holds before a move
    /// replaces it. `moved` is the source's file id: a destination that is the
    /// source itself (another spelling of its name, or a hard link to it) is
    /// not replaced by the move.
    pub(crate) fn read(to: &super::safe_io::Entry, path: &Path, moved: (u64, u64)) -> Replaced {
        use super::safe_io::Kind;
        let meta = match to.meta() {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Replaced::Nothing,
            Err(e) => return Replaced::Lost(format!("it could not be read: {e}")),
        };
        if meta.id == moved {
            return Replaced::Nothing;
        }
        let too_big = || {
            Replaced::Lost(format!(
                "it is a file larger than {} MiB or could not be read",
                MAX_PER_ENTRY_BYTES >> 20
            ))
        };
        match meta.kind {
            Kind::File if meta.size as usize <= MAX_PER_ENTRY_BYTES => {
                match super::safe_io::read(path, MAX_PER_ENTRY_BYTES) {
                    Ok(bytes) if bytes.len() <= MAX_PER_ENTRY_BYTES => Replaced::File {
                        bytes,
                        mode: meta.mode,
                    },
                    _ => too_big(),
                }
            }
            Kind::File => too_big(),
            Kind::Dir => Replaced::EmptyDir { mode: meta.mode },
            Kind::Symlink | Kind::Other => Replaced::Lost("it is a link or special file".into()),
        }
    }

    fn bytes(&self) -> usize {
        match self {
            Replaced::File { bytes, .. } => bytes.len(),
            _ => 0,
        }
    }
}

/// One regular file inside a folder snapshot.
#[derive(Clone)]
struct FolderFile {
    /// Path relative to the folder; every component is a plain name.
    rel: PathBuf,
    bytes: Vec<u8>,
    mode: u32,
}

/// The contents of a folder as read before it was deleted: its subfolders
/// (each listed after its parent, with its permission bits), its regular
/// files, and the folder's own permission bits.
#[derive(Clone)]
pub(crate) struct FolderSnapshot {
    mode: u32,
    dirs: Vec<(PathBuf, u32)>,
    files: Vec<FolderFile>,
    bytes: usize,
}

impl FolderSnapshot {
    /// An empty folder with permission bits `mode`.
    pub(crate) fn empty(mode: u32) -> FolderSnapshot {
        FolderSnapshot {
            mode,
            dirs: Vec::new(),
            files: Vec::new(),
            bytes: 0,
        }
    }
}

impl FolderSnapshot {
    /// Read the folder at `root` (canonical, as the path gates return it).
    /// Errs with the reason undo could not bring it back: too large, or it
    /// holds a link or special file. Nothing is read through a symlink.
    pub(crate) fn read(root: &Path) -> Result<FolderSnapshot, String> {
        use super::safe_io::{Dir, Entry, Kind};
        let mode = Entry::open(root)
            .and_then(|e| e.meta())
            .map_err(|e| format!("the folder could not be read: {e}"))?
            .mode;
        let mut snap = FolderSnapshot::empty(mode);
        let mut entries = 0usize;
        let mut pending = vec![PathBuf::new()];
        while let Some(rel) = pending.pop() {
            let dir = Dir::open(&root.join(&rel))
                .map_err(|e| format!("{} could not be read: {e}", shown(&rel)))?;
            let mut names = dir
                .names(MAX_FOLDER_ENTRIES + 1)
                .map_err(|e| format!("{} could not be listed: {e}", shown(&rel)))?;
            names.sort();
            for name in names {
                entries += 1;
                if entries > MAX_FOLDER_ENTRIES {
                    return Err(format!("it holds more than {MAX_FOLDER_ENTRIES} entries"));
                }
                let child = rel.join(&name);
                let meta = dir
                    .meta(&name)
                    .map_err(|e| format!("{} could not be read: {e}", child.display()))?;
                match meta.kind {
                    Kind::Dir => {
                        snap.dirs.push((child.clone(), meta.mode));
                        pending.push(child);
                    }
                    Kind::File => {
                        let too_big = || {
                            format!(
                                "{} is larger than {} MiB",
                                child.display(),
                                MAX_PER_ENTRY_BYTES >> 20
                            )
                        };
                        if meta.size as usize > MAX_PER_ENTRY_BYTES {
                            return Err(too_big());
                        }
                        let bytes = super::safe_io::read(&root.join(&child), MAX_PER_ENTRY_BYTES)
                            .map_err(|e| {
                            format!("{} could not be read: {e}", child.display())
                        })?;
                        if bytes.len() > MAX_PER_ENTRY_BYTES {
                            return Err(too_big());
                        }
                        snap.bytes += bytes.len();
                        if snap.bytes > MAX_FOLDER_BYTES {
                            return Err(format!(
                                "its files hold more than {} MiB",
                                MAX_FOLDER_BYTES >> 20
                            ));
                        }
                        snap.files.push(FolderFile {
                            rel: child,
                            bytes,
                            mode: meta.mode,
                        });
                    }
                    Kind::Symlink | Kind::Other => {
                        return Err(format!(
                            "{} is a link or special file, which undo cannot recreate",
                            child.display()
                        ));
                    }
                }
            }
        }
        Ok(snap)
    }

    /// Recreate the folder at `root`, which must not exist, with every
    /// folder's and file's permission bits. Everything made here is removed
    /// again if any step fails. Returns the files written.
    fn restore(&self, root: &Path) -> std::io::Result<usize> {
        use super::safe_io::Entry;
        let mut made_dirs: Vec<PathBuf> = Vec::new();
        let mut made_files: Vec<PathBuf> = Vec::new();
        let dirs: Vec<(PathBuf, u32)> = std::iter::once((root.to_path_buf(), self.mode))
            .chain(self.dirs.iter().map(|(d, m)| (root.join(d), *m)))
            .collect();
        let mut run = || -> std::io::Result<usize> {
            for (dir, _) in &dirs {
                if !Entry::open(dir)?.make_dir()? {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        format!("{} exists again", dir.display()),
                    ));
                }
                made_dirs.push(dir.clone());
            }
            let mut last = None;
            for f in &self.files {
                let path = root.join(&f.rel);
                last = Some(super::safe_io::write_new_in_batch(&path, &f.bytes, f.mode)?);
                made_files.push(path);
            }
            if let Some(last) = &last {
                super::safe_io::flush_batch(last)?;
            }
            // Folder bits last, deepest first, so a read-only folder is
            // filled before it becomes read-only.
            for (dir, mode) in dirs.iter().rev() {
                Entry::open(dir)?.set_mode(*mode)?;
            }
            Ok(self.files.len())
        };
        let out = run();
        if out.is_err() {
            for p in &made_dirs {
                let _ = Entry::open(p).and_then(|e| e.set_mode(0o700));
            }
            for p in made_files.iter().rev() {
                let _ = Entry::open(p).and_then(|e| e.remove_file());
            }
            for p in made_dirs.iter().rev() {
                let _ = Entry::open(p).and_then(|e| e.remove_empty_dir());
            }
        }
        out
    }
}

/// A relative path for messages; the folder itself is "the folder".
fn shown(rel: &Path) -> String {
    if rel.as_os_str().is_empty() {
        "the folder".into()
    } else {
        rel.display().to_string()
    }
}

#[derive(Clone)]
struct Entry {
    path: PathBuf,
    prior: PriorState,
    /// Canonical parent path at capture time. Re-checked at undo to catch
    /// parent-dir symlink races: an attacker who swaps the parent to a
    /// symlink between capture and undo would otherwise have the restore
    /// write the captured bytes into the swap target's filesystem. The restore
    /// itself refuses a symlink anywhere in the path (`safe_io`); this check
    /// also notices a parent that was replaced by another real folder.
    /// (Audit C2-undo, 2026-05-26.)
    canonical_parent: Option<PathBuf>,
    /// Wall-clock ms since epoch when the snapshot was taken. Surfaced to
    /// the user so the undo confirmation can show "from N seconds ago".
    taken_at_ms: u64,
    /// Free-form label describing what produced the snapshot
    /// (`write_file` / `edit_file` / `multi_edit`).
    kind: &'static str,
}

/// Canonical of the parent directory of `p`, or `None` if `p` has no parent
/// or the parent does not currently resolve. Stored at capture time and
/// re-checked at undo time to detect parent-swap races.
fn canonical_parent_of(p: &Path) -> Option<PathBuf> {
    p.parent().and_then(|par| std::fs::canonicalize(par).ok())
}

static STACK: Lazy<Mutex<VecDeque<Entry>>> = Lazy::new(|| Mutex::new(VecDeque::new()));

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Snapshot using bytes the caller already has in memory — avoids a
/// second read for callers (like `edit_file`) that just loaded the file.
pub fn capture_with_bytes(path: &Path, prior_bytes: Vec<u8>, kind: &'static str) {
    if prior_bytes.len() > MAX_PER_ENTRY_BYTES {
        return;
    }
    push(path, PriorState::Bytes(prior_bytes), kind);
}

/// Bytes an entry holds.
fn entry_bytes(e: &Entry) -> usize {
    match &e.prior {
        PriorState::Bytes(b) => b.len(),
        PriorState::Absent => 0,
        PriorState::Folder(f) => f.bytes,
        PriorState::Moved(m) => m.replaced.bytes(),
    }
}

/// Push a snapshot of `path`, then drop the oldest entries past the count
/// and byte caps (never the one just pushed).
fn push(path: &Path, prior: PriorState, kind: &'static str) {
    let canonical_parent = canonical_parent_of(path);
    let mut s = STACK.lock();
    s.push_back(Entry {
        path: path.to_path_buf(),
        prior,
        canonical_parent,
        taken_at_ms: now_ms(),
        kind,
    });
    let mut total: usize = s.iter().map(entry_bytes).sum();
    while s.len() > 1 && (s.len() > MAX_ENTRIES || total > MAX_STACK_BYTES) {
        if let Some(old) = s.pop_front() {
            total -= entry_bytes(&old);
        }
    }
}

/// Record a folder deleted from `path` so undo recreates it. Call only after
/// the delete succeeded.
pub fn capture_folder(path: &Path, snap: FolderSnapshot, kind: &'static str) {
    push(path, PriorState::Folder(snap), kind);
}

/// Record a move of the entry with file id `id` from `from` to `to` (both
/// canonical), which replaced `replaced`. Call only after the move succeeded.
/// Returns why undo cannot put back what the move replaced, if it cannot.
pub fn capture_move(
    from: &Path,
    to: &Path,
    id: (u64, u64),
    replaced: Replaced,
    kind: &'static str,
) -> Option<String> {
    let note = match &replaced {
        Replaced::Lost(why) => Some(why.clone()),
        _ => None,
    };
    push(
        to,
        PriorState::Moved(Move {
            from: from.to_path_buf(),
            from_parent: canonical_parent_of(from),
            id,
            replaced,
        }),
        kind,
    );
    note
}

/// Record that `path` did not exist before an operation that just created it,
/// so undo removes it. Call only after the create succeeded.
pub fn capture_created(path: &Path, kind: &'static str) {
    push(path, PriorState::Absent, kind);
}

/// Snapshot the current contents of `path` (or mark it absent) before a
/// mutating operation. Skips a file larger than the
/// per-entry cap so we never block a legitimate large write — the user
/// just loses undo coverage for that one file. `path` must be canonical, as the
/// path gates return it.
pub fn capture(path: &Path, kind: &'static str) {
    capture_file(path, kind);
}

/// [`capture`], returning whether a snapshot was recorded.
pub fn capture_file(path: &Path, kind: &'static str) -> bool {
    let prior = match std::fs::metadata(path) {
        Ok(md) if md.is_file() => {
            if md.len() as usize > MAX_PER_ENTRY_BYTES {
                return false;
            }
            match super::safe_io::read(path, MAX_PER_ENTRY_BYTES) {
                Ok(b) if b.len() <= MAX_PER_ENTRY_BYTES => PriorState::Bytes(b),
                _ => return false,
            }
        }
        Ok(_) => return false, // directory — not a write_file target
        Err(_) => PriorState::Absent,
    };
    push(path, prior, kind);
    true
}

#[derive(Serialize)]
pub struct UndoEntry {
    pub path: String,
    pub kind: &'static str,
    pub taken_at_ms: u64,
    pub size_bytes: usize,
    pub was_absent: bool,
    /// The entry recreates a deleted folder with everything in it.
    pub folder: bool,
    /// The entry moves `path` back here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
}

/// List the current undo stack newest-first so the model (or a future UI)
/// can show what `agent_undo` would revert next.
pub fn list_undo() -> Vec<UndoEntry> {
    let s = STACK.lock();
    s.iter()
        .rev()
        .map(|e| UndoEntry {
            path: e.path.to_string_lossy().into_owned(),
            kind: e.kind,
            taken_at_ms: e.taken_at_ms,
            size_bytes: entry_bytes(e),
            was_absent: matches!(e.prior, PriorState::Absent),
            folder: matches!(e.prior, PriorState::Folder(_)),
            moved_from: moved_from(e),
        })
        .collect()
}

fn moved_from(e: &Entry) -> Option<String> {
    match &e.prior {
        PriorState::Moved(m) => Some(m.from.to_string_lossy().into_owned()),
        _ => None,
    }
}

#[derive(Serialize)]
pub struct UndoResult {
    pub path: String,
    pub kind: &'static str,
    pub restored_bytes: usize,
    pub was_absent: bool,
    /// A deleted folder was recreated.
    pub folder: bool,
    /// Files written back (a folder's files, or the one file).
    pub restored_files: usize,
    /// Where a moved entry was moved back to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
}

/// Why an undo did not happen, and whether its snapshot stays on the stack.
enum Refusal {
    /// The snapshot can never be applied safely; it is dropped.
    Drop(String),
    /// The undo can be tried again once the cause is fixed; it is kept.
    Keep(String),
}

/// Restore the most recent snapshot: write the file back, delete a file the
/// change created, or recreate a deleted folder. The entry leaves the stack
/// only when the restore happened or can never happen; otherwise it stays so
/// the undo can be tried again. Returns the entry that was restored so the
/// caller can surface "Reverted X" to the user.
pub fn undo_last() -> Result<UndoResult, String> {
    // Held throughout, so no snapshot is pushed between the restore and the
    // pop that follows it.
    let mut stack = STACK.lock();
    let Some(entry) = stack.back() else {
        return Err("nothing to undo".into());
    };
    match restore(entry) {
        Ok(done) => {
            stack.pop_back();
            Ok(done)
        }
        Err(Refusal::Drop(why)) => {
            stack.pop_back();
            Err(format!("{why}; the snapshot was dropped"))
        }
        Err(Refusal::Keep(why)) => Err(format!(
            "{why}; the snapshot is kept, so undo can be tried again"
        )),
    }
}

fn restore(entry: &Entry) -> Result<UndoResult, Refusal> {
    let path = &entry.path;

    // Audit C2-undo (2026-05-26): re-validate the parent directory canonical
    // matches what we saw at capture time. If the parent has been swapped
    // for a symlink (or replaced wholesale) between capture and undo, refuse
    // the restore.
    if let Some(captured_parent) = &entry.canonical_parent {
        let now_parent = canonical_parent_of(path);
        if now_parent.as_ref() != Some(captured_parent) {
            return Err(Refusal::Drop(format!(
                "undo refused: parent directory of {} changed since snapshot",
                path.display()
            )));
        }
    }

    // Also re-validate against the current workspace root if one is set.
    // `agent_set_workspace` calls `clear()` on change so under normal flow
    // every entry's path is already inside the current root, but a malicious
    // mutation of STACK from a renderer-side IPC would bypass that gate. The
    // assertion here is a defense-in-depth backstop.
    // An unavailable workspace refuses the undo rather than skipping the check.
    if let Some(ws) = crate::agent::workspace::chosen_root().map_err(Refusal::Keep)? {
        let moved_from_outside =
            matches!(&entry.prior, PriorState::Moved(m) if !m.from.starts_with(&ws));
        if !path.starts_with(&ws) || moved_from_outside {
            return Err(Refusal::Drop(
                "undo refused: target is outside current workspace".into(),
            ));
        }
    }

    let done = |restored_bytes: usize, was_absent: bool, restored_files: usize| UndoResult {
        path: path.to_string_lossy().into_owned(),
        kind: entry.kind,
        restored_bytes,
        was_absent,
        folder: matches!(entry.prior, PriorState::Folder(_)),
        restored_files,
        moved_from: moved_from(entry),
    };
    match &entry.prior {
        PriorState::Bytes(bytes) => {
            // `safe_io` refuses a symlink swapped in since the snapshot, so the
            // bytes can only go back to the file they came from.
            super::safe_io::write(path, bytes, false, 0o666)
                .map_err(|e| Refusal::Keep(format!("restore write failed: {e}")))?;
            Ok(done(bytes.len(), false, 1))
        }
        PriorState::Absent => {
            // File didn't exist before the captured edit — undoing the
            // create means deleting it. Ignore not-found in case the user
            // already removed it manually.
            match super::safe_io::Entry::open(path).and_then(|e| e.remove_file()) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(Refusal::Keep(format!("restore delete failed: {e}"))),
            }
            Ok(done(0, true, 0))
        }
        PriorState::Folder(snap) => {
            // Never merged into, or put over, something made there since.
            if std::fs::symlink_metadata(path).is_ok() {
                return Err(Refusal::Keep(format!(
                    "undo refused: {} exists again; move it away first",
                    path.display()
                )));
            }
            let files = snap
                .restore(path)
                .map_err(|e| Refusal::Keep(format!("folder restore failed: {e}")))?;
            Ok(done(snap.bytes, false, files))
        }
        PriorState::Moved(m) => {
            let files = restore_move(path, m)?;
            Ok(done(m.replaced.bytes(), false, files))
        }
    }
}

/// Move the entry at `path` back to `m.from`, then put back what the move
/// replaced. All or nothing: when that cannot be put back, the entry returns
/// to `path`. Returns the files written.
fn restore_move(path: &Path, m: &Move) -> Result<usize, Refusal> {
    use super::safe_io::Entry as At;
    use std::io::ErrorKind::{AlreadyExists, NotFound};
    use std::io::Write as _;
    if m.from_parent.is_some() && canonical_parent_of(&m.from) != m.from_parent {
        return Err(Refusal::Drop(format!(
            "undo refused: parent directory of {} changed since snapshot",
            m.from.display()
        )));
    }
    let failed =
        |p: &Path, e: std::io::Error| Refusal::Keep(format!("undo failed: {}: {e}", p.display()));
    let here = At::open(path).map_err(|e| failed(path, e))?;
    let there = At::open(&m.from).map_err(|e| failed(&m.from, e))?;
    match here.meta() {
        Ok(meta) if meta.id == m.id => {}
        Ok(_) => {
            return Err(Refusal::Drop(format!(
                "undo refused: {} is no longer the entry that was moved there",
                path.display()
            )))
        }
        Err(e) if e.kind() == NotFound => {
            return Err(Refusal::Drop(format!(
                "undo refused: the entry moved to {} is gone",
                path.display()
            )))
        }
        Err(e) => return Err(failed(path, e)),
    }
    // The old name may still lead to the moved entry itself (another spelling
    // of it, or a hard link); anything else there is never replaced.
    let same = match there.meta() {
        Ok(meta) if meta.id == m.id => true,
        Ok(_) => {
            return Err(Refusal::Keep(format!(
                "undo refused: {} exists again; move it away first",
                m.from.display()
            )))
        }
        Err(e) if e.kind() == NotFound => false,
        Err(e) => return Err(failed(&m.from, e)),
    };
    here.rename_to(&there, same)
        .map_err(|e| Refusal::Keep(format!("moving {} back failed: {e}", path.display())))?;
    // Whatever this makes is removed again when a later step fails.
    let put_back = || -> std::io::Result<usize> {
        match &m.replaced {
            Replaced::File { bytes, mode } => {
                let mut f = super::safe_io::open_write(path, true, *mode)?;
                if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
                    let _ = At::open(path).and_then(|e| e.remove_file());
                    return Err(e);
                }
                Ok(1)
            }
            Replaced::EmptyDir { mode } => {
                let dir = At::open(path)?;
                if !dir.make_dir()? {
                    return Err(std::io::Error::new(
                        AlreadyExists,
                        "a folder is there again",
                    ));
                }
                if let Err(e) = dir.set_mode(*mode) {
                    let _ = dir.remove_empty_dir();
                    return Err(e);
                }
                Ok(0)
            }
            Replaced::Nothing | Replaced::Lost(_) => Ok(0),
        }
    };
    put_back().map_err(|e| match there.rename_to(&here, false) {
        Ok(()) => Refusal::Keep(format!(
            "putting back what the move replaced at {} failed: {e}",
            path.display()
        )),
        Err(back) => Refusal::Drop(format!(
            "the entry is back at {}, but what the move replaced at {} could not be put \
             back ({e}) and the move could not be redone ({back})",
            m.from.display(),
            path.display()
        )),
    })
}

/// Empty the stack — used by the IPC layer when the workspace root
/// changes so a stale snapshot can't be re-applied against a different
/// project.
pub fn clear() {
    STACK.lock().clear();
}

#[cfg(test)]
mod tests {
    //! These tests mutate the global STACK so we serialize them through a
    //! per-test mutex. Cargo runs tests in parallel by default and the global
    //! state makes them race otherwise.
    use super::*;
    use parking_lot::Mutex as PLMutex;
    use std::io::Write;

    static TEST_LOCK: PLMutex<()> = PLMutex::new(());

    #[test]
    fn undo_restores_prior_bytes() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let p = std::fs::canonicalize(dir.path()).unwrap().join("a.txt");
        std::fs::write(&p, b"hello").unwrap();
        capture(&p, "test");
        std::fs::write(&p, b"world").unwrap();
        let r = undo_last().unwrap();
        assert_eq!(r.restored_bytes, b"hello".len());
        assert_eq!(std::fs::read(&p).unwrap(), b"hello");
    }

    #[test]
    fn undo_deletes_created_file() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let p = std::fs::canonicalize(dir.path()).unwrap().join("new.txt");
        capture(&p, "test"); // file doesn't exist → records Absent
        std::fs::write(&p, b"created").unwrap();
        let r = undo_last().unwrap();
        assert!(r.was_absent);
        assert!(!p.exists());
    }

    #[test]
    fn stack_caps_at_max_entries() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        for i in 0..(MAX_ENTRIES + 10) {
            let p = std::fs::canonicalize(dir.path())
                .unwrap()
                .join(format!("f{i}.txt"));
            let mut f = std::fs::File::create(&p).unwrap();
            f.write_all(b"x").unwrap();
            capture(&p, "test");
        }
        assert_eq!(list_undo().len(), MAX_ENTRIES);
    }

    /// A folder with a file over the per-file cap is not recorded.
    #[test]
    fn folder_snapshot_refuses_what_it_cannot_hold() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("small"), b"x").unwrap();
        assert_eq!(FolderSnapshot::read(&root).unwrap().files.len(), 1);
        std::fs::write(root.join("big"), vec![0u8; MAX_PER_ENTRY_BYTES + 1]).unwrap();
        let e = FolderSnapshot::read(&root).err().unwrap();
        assert!(e.contains("larger than"), "{e}");
    }

    /// A restore that fails part way removes what it made.
    #[test]
    fn a_failed_folder_restore_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap().join("gone");
        let file = |rel: &str| FolderFile {
            rel: rel.into(),
            bytes: b"x".to_vec(),
            mode: 0o644,
        };
        let snap = FolderSnapshot {
            mode: 0o755,
            dirs: vec![("sub".into(), 0o755)],
            files: vec![file("a.txt"), file("sub/b.txt"), file("missing/c.txt")],
            bytes: 3,
        };
        assert!(snap.restore(&root).is_err());
        assert!(std::fs::symlink_metadata(&root).is_err());
    }

    #[test]
    fn undo_empty_errors() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let r = undo_last();
        assert!(r.is_err());
    }
}
