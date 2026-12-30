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
//! files, so one undo recreates the whole folder where it was; when the delete
//! stopped part way, undo writes back only what it removed. A move is one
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
    /// A file's contents, and its permission bits when they were read: a file
    /// gone since comes back with them.
    Bytes {
        bytes: Vec<u8>,
        mode: Option<u32>,
    },
    Absent,
    /// A change to a file too large to keep a copy of: undo can only say so.
    Unsaved,
    /// A folder that was deleted, recreated as a whole by undo.
    Folder(FolderSnapshot),
    /// The part of a folder that a delete which stopped part way removed.
    /// Undo writes it back and leaves what is still there, inside the folder
    /// `left` (its file id) only, or recreates it once that folder is gone.
    FolderRest {
        snap: FolderSnapshot,
        left: (u64, u64),
    },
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

    /// Whether undo holds something to put back.
    fn held(&self) -> bool {
        matches!(self, Replaced::File { .. } | Replaced::EmptyDir { .. })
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

    /// Write the folder back at `root`, every folder and file with its
    /// permission bits. Without `merge`, `root` must not exist. With `merge`,
    /// only what is missing is made, and folders and files still there are
    /// left as they are. Everything made here is removed again if any step
    /// fails. Returns the files and bytes written.
    fn restore(&self, root: &Path, merge: bool) -> std::io::Result<(usize, usize)> {
        use super::safe_io::Entry;
        use std::io::ErrorKind::AlreadyExists;
        let mut made_dirs: Vec<(PathBuf, u32)> = Vec::new();
        let mut made_files: Vec<PathBuf> = Vec::new();
        let dirs = std::iter::once((root.to_path_buf(), self.mode))
            .chain(self.dirs.iter().map(|(d, m)| (root.join(d), *m)));
        let run = || -> std::io::Result<(usize, usize)> {
            for (dir, mode) in dirs {
                if Entry::open(&dir)?.make_dir()? {
                    made_dirs.push((dir, mode));
                } else if !merge {
                    return Err(std::io::Error::new(
                        AlreadyExists,
                        format!("{} exists again", dir.display()),
                    ));
                }
            }
            let (mut files, mut bytes, mut last) = (0usize, 0usize, None);
            for f in &self.files {
                let path = root.join(&f.rel);
                match super::safe_io::write_new_in_batch(&path, &f.bytes, f.mode) {
                    Ok(file) => last = Some(file),
                    // Never replaced: a file still there stays as it is.
                    Err(e) if merge && e.kind() == AlreadyExists => continue,
                    Err(e) => return Err(e),
                }
                made_files.push(path);
                files += 1;
                bytes += f.bytes.len();
            }
            if let Some(last) = &last {
                super::safe_io::flush_batch(last)?;
            }
            // Folder bits last, deepest first, so a read-only folder is
            // filled before it becomes read-only.
            for (dir, mode) in made_dirs.iter().rev() {
                Entry::open(dir)?.set_mode(*mode)?;
            }
            Ok((files, bytes))
        };
        let out = run();
        if out.is_err() {
            for (p, _) in &made_dirs {
                let _ = Entry::open(p).and_then(|e| e.set_mode(0o700));
            }
            for p in made_files.iter().rev() {
                let _ = Entry::open(p).and_then(|e| e.remove_file());
            }
            for (p, _) in made_dirs.iter().rev() {
                let _ = Entry::open(p).and_then(|e| e.remove_empty_dir());
            }
        }
        out
    }

    /// Every place a restore at `root` makes: the folder, its subfolders and
    /// its files.
    fn paths(&self, root: &Path) -> Vec<PathBuf> {
        std::iter::once(root.to_path_buf())
            .chain(self.dirs.iter().map(|(d, _)| root.join(d)))
            .chain(self.files.iter().map(|f| root.join(&f.rel)))
            .collect()
    }

    /// How many of the folder's subfolders and files are gone from `root`.
    fn missing(&self, root: &Path) -> usize {
        self.dirs.iter().filter(|(d, _)| gone(root, d)).count()
            + self.files.iter().filter(|f| gone(root, &f.rel)).count()
    }

    /// The part of the folder that is gone from `root`: the files and
    /// subfolders that are gone, and the subfolders that hold them.
    fn only_missing(self, root: &Path) -> FolderSnapshot {
        let files: Vec<FolderFile> = self
            .files
            .into_iter()
            .filter(|f| gone(root, &f.rel))
            .collect();
        let mut needed: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
        let gone_dirs = self.dirs.iter().map(|(d, _)| d).filter(|d| gone(root, d));
        for rel in files.iter().map(|f| &f.rel).chain(gone_dirs) {
            let mut at = Some(rel.as_path());
            while let Some(p) = at.filter(|p| !p.as_os_str().is_empty()) {
                needed.insert(p.to_path_buf());
                at = p.parent();
            }
        }
        FolderSnapshot {
            mode: self.mode,
            dirs: self
                .dirs
                .into_iter()
                .filter(|(d, _)| needed.contains(d))
                .collect(),
            bytes: files.iter().map(|f| f.bytes.len()).sum(),
            files,
        }
    }
}

/// Whether `rel` is gone from the folder `root`.
fn gone(root: &Path, rel: &Path) -> bool {
    matches!(
        super::safe_io::Entry::open(&root.join(rel)).and_then(|e| e.meta()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
    )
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
    /// Names this entry and no other, for the lifetime of the app.
    id: u64,
}

/// The id of the next entry.
static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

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
        push(path, PriorState::Unsaved, kind);
        return;
    }
    let mode = std::fs::symlink_metadata(path)
        .ok()
        .filter(|md| md.is_file())
        .map(|md| file_mode(&md));
    push(
        path,
        PriorState::Bytes {
            bytes: prior_bytes,
            mode,
        },
        kind,
    );
}

/// The permission bits of a file (`0o777`; never setuid, setgid or sticky).
fn file_mode(md: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    md.permissions().mode() & 0o777
}

/// Bytes an entry holds.
fn entry_bytes(e: &Entry) -> usize {
    match &e.prior {
        PriorState::Bytes { bytes, .. } => bytes.len(),
        PriorState::Absent | PriorState::Unsaved => 0,
        PriorState::Folder(f) | PriorState::FolderRest { snap: f, .. } => f.bytes,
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
        id: NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
    });
    let mut total: usize = s.iter().map(entry_bytes).sum();
    while s.len() > 1 && (s.len() > MAX_ENTRIES || total > MAX_STACK_BYTES) {
        if let Some(old) = s.pop_front() {
            total -= entry_bytes(&old);
        }
    }
}

/// Record a folder deleted from `path` so undo recreates it. Call only after
/// the delete succeeded. Records nothing, and says why, when the write gates
/// would refuse to put it back.
pub fn capture_folder(path: &Path, snap: FolderSnapshot, kind: &'static str) -> Result<(), String> {
    super::fs::check_restore_together(&snap.paths(path))?;
    push(path, PriorState::Folder(snap), kind);
    Ok(())
}

/// Record a folder at `path` whose delete stopped part way, read as `snap`
/// before the delete, so undo writes back what the delete removed and nothing
/// else. `Ok(false)` when nothing is missing, so there is nothing to undo;
/// `Err` says why undo cannot bring back what was removed.
pub fn capture_folder_rest(
    path: &Path,
    snap: FolderSnapshot,
    kind: &'static str,
) -> Result<bool, String> {
    use super::safe_io::{Entry as At, Kind};
    match At::open(path).and_then(|e| e.meta()) {
        Ok(meta) if meta.kind == Kind::Dir => {
            if snap.missing(path) == 0 {
                return Ok(false);
            }
            let snap = snap.only_missing(path);
            super::fs::check_restore_together(&snap.paths(path))?;
            push(
                path,
                PriorState::FolderRest {
                    snap,
                    left: meta.id,
                },
                kind,
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => capture_folder(path, snap, kind)?,
        Ok(_) => return Err("something other than the folder is there now".into()),
        Err(e) => return Err(format!("the folder could not be read: {e}")),
    }
    Ok(true)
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
/// mutating operation. A file larger than the per-entry cap never blocks the
/// write: an entry without a copy records that this change cannot be undone, so
/// the next undo does not revert an older one unnoticed. `path` must be
/// canonical, as the path gates return it.
pub fn capture(path: &Path, kind: &'static str) {
    let too_big = || {
        std::fs::metadata(path)
            .is_ok_and(|md| md.is_file() && md.len() as usize > MAX_PER_ENTRY_BYTES)
    };
    if !capture_file(path, kind) && too_big() {
        push(path, PriorState::Unsaved, kind);
    }
}

/// Drop the newest entry if it is a snapshot of `path` and the file still holds
/// it: the change it was taken for did not happen.
pub fn discard_if_unchanged(path: &Path) {
    let mut stack = STACK.lock();
    let unchanged = stack.back().is_some_and(|e| {
        e.path == path && matches!(&e.prior, PriorState::Bytes { bytes, .. } if holds(path, bytes))
    });
    if unchanged {
        stack.pop_back();
    }
}

/// Whether the file at `path` holds exactly `bytes`.
fn holds(path: &Path, bytes: &[u8]) -> bool {
    super::safe_io::read(path, bytes.len()).is_ok_and(|now| now == bytes)
}

/// [`capture`], returning whether a snapshot was recorded.
pub fn capture_file(path: &Path, kind: &'static str) -> bool {
    let prior = match std::fs::metadata(path) {
        Ok(md) if md.is_file() => {
            if md.len() as usize > MAX_PER_ENTRY_BYTES {
                return false;
            }
            match super::safe_io::read(path, MAX_PER_ENTRY_BYTES) {
                Ok(bytes) if bytes.len() <= MAX_PER_ENTRY_BYTES => PriorState::Bytes {
                    bytes,
                    mode: Some(file_mode(&md)),
                },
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
    /// What [`undo_newest`] is given to revert this entry.
    pub id: u64,
    pub path: String,
    pub kind: &'static str,
    pub taken_at_ms: u64,
    pub size_bytes: usize,
    pub was_absent: bool,
    /// The entry recreates a deleted folder with everything in it, or writes
    /// back what a delete that stopped part way removed from it.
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
            id: e.id,
            path: e.path.to_string_lossy().into_owned(),
            kind: e.kind,
            taken_at_ms: e.taken_at_ms,
            size_bytes: entry_bytes(e),
            was_absent: matches!(e.prior, PriorState::Absent),
            folder: matches!(
                e.prior,
                PriorState::Folder(_) | PriorState::FolderRest { .. }
            ),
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
    /// What the undo could not do, when it did only part of the change back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Why an undo did not happen, and whether its snapshot stays on the stack.
enum Refusal {
    /// The snapshot can never be applied safely; it is dropped.
    Drop(String),
    /// The undo can be tried again once the cause is fixed; it is kept.
    Keep(String),
}

/// A refusal by the file tools' write gates, which judge the place as it is
/// now; the snapshot is kept for when the cause is gone.
fn gate(checked: Result<(), String>) -> Result<(), Refusal> {
    checked.map_err(|e| Refusal::Keep(format!("undo refused: {e}")))
}

/// Restore the most recent snapshot, whatever it is (tests only; the app
/// reverts the entry the person was shown, see [`undo_newest`]).
#[cfg(test)]
pub fn undo_last() -> Result<UndoResult, String> {
    undo_top(None)
}

/// Restore the most recent snapshot when it is entry `id` (from
/// [`list_undo`]), the one the person was shown: write the file back, delete
/// a file the change created, recreate a deleted folder or move an entry
/// back. When a newer change was recorded since, or `id` is gone, nothing is
/// undone. The entry leaves the stack only when the restore happened or can
/// never happen; otherwise it stays so the undo can be tried again. Returns
/// the entry that was restored so the caller can surface "Reverted X".
pub fn undo_newest(id: u64) -> Result<UndoResult, String> {
    undo_top(Some(id))
}

fn undo_top(expected: Option<u64>) -> Result<UndoResult, String> {
    // Held throughout, so no snapshot is pushed between the restore and the
    // pop that follows it.
    let mut stack = STACK.lock();
    let Some(entry) = stack.back() else {
        return Err("nothing to undo".into());
    };
    if expected.is_some_and(|id| id != entry.id) {
        return Err(
            "the most recent change is no longer the one that was shown for this undo, so \
             nothing was undone; look at what undo would revert now and ask again"
                .into(),
        );
    }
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
        // A folder that is only missing can be put back.
        if now_parent.is_none() {
            return Err(Refusal::Keep(format!(
                "undo refused: parent directory of {} is missing",
                path.display()
            )));
        }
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
        folder: matches!(
            entry.prior,
            PriorState::Folder(_) | PriorState::FolderRest { .. }
        ),
        restored_files,
        moved_from: moved_from(entry),
        note: None,
    };
    match &entry.prior {
        PriorState::Bytes { bytes, mode } => {
            gate(super::fs::check_restore(path, false))?;
            // Nothing to write: also how the entry of a write that failed
            // leaves the stack when the file cannot be written.
            if holds(path, bytes) {
                return Ok(UndoResult {
                    note: Some(format!("{} already held this content", path.display())),
                    ..done(0, false, 0)
                });
            }
            // `safe_io` refuses a symlink swapped in since the snapshot, so the
            // bytes can only go back to the file they came from. A file gone
            // since comes back with its own permission bits; one still there
            // keeps its own.
            let created = match mode {
                Some(mode) => match super::safe_io::write_new_exact(path, bytes, *mode) {
                    Ok(()) => true,
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
                    Err(e) => return Err(Refusal::Keep(format!("restore write failed: {e}"))),
                },
                None => false,
            };
            if !created {
                super::safe_io::write(path, bytes, false, 0o666)
                    .map_err(|e| Refusal::Keep(format!("restore write failed: {e}")))?;
            }
            Ok(done(bytes.len(), false, 1))
        }
        PriorState::Absent => {
            // File didn't exist before the captured edit — undoing the
            // create means deleting it. Ignore not-found in case the user
            // already removed it manually.
            gate(super::fs::check_restore(path, true))?;
            match super::safe_io::Entry::open(path).and_then(|e| e.remove_file()) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(Refusal::Keep(format!("restore delete failed: {e}"))),
            }
            Ok(done(0, true, 0))
        }
        PriorState::Unsaved => Err(Refusal::Drop(format!(
            "undo cannot revert the change to {}: the file was larger than {} MiB, so no copy \
             was kept. The next undo goes to the change before it",
            path.display(),
            MAX_PER_ENTRY_BYTES >> 20
        ))),
        PriorState::Folder(snap) => {
            // Never merged into, or put over, something made there since.
            if std::fs::symlink_metadata(path).is_ok() {
                return Err(Refusal::Keep(format!(
                    "undo refused: {} exists again; move it away first",
                    path.display()
                )));
            }
            gate(super::fs::check_restore_together(&snap.paths(path)))?;
            let (files, bytes) = snap
                .restore(path, false)
                .map_err(|e| Refusal::Keep(format!("folder restore failed: {e}")))?;
            Ok(done(bytes, false, files))
        }
        PriorState::FolderRest { snap, left } => {
            // Written into only while it is still the folder the delete left.
            let merge = match super::safe_io::Entry::open(path).and_then(|e| e.meta()) {
                Ok(meta) if meta.kind == super::safe_io::Kind::Dir && meta.id == *left => true,
                Ok(_) => {
                    return Err(Refusal::Keep(format!(
                        "undo refused: {} is no longer the folder the delete left; move it \
                         away first",
                        path.display()
                    )))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(e) => return Err(Refusal::Keep(format!("folder restore failed: {e}"))),
            };
            gate(super::fs::check_restore_together(&snap.paths(path)))?;
            let (files, bytes) = snap
                .restore(path, merge)
                .map_err(|e| Refusal::Keep(format!("folder restore failed: {e}")))?;
            Ok(done(bytes, false, files))
        }
        PriorState::Moved(m) => match restore_move(path, m)? {
            MoveUndo::MovedBack(files) => Ok(done(m.replaced.bytes(), false, files)),
            MoveUndo::OnlyReplaced(files) => Ok(UndoResult {
                moved_from: None,
                note: Some(format!(
                    "the entry moved to {} is gone, so it was not moved back to {}; what \
                     the move replaced is back",
                    path.display(),
                    m.from.display()
                )),
                ..done(m.replaced.bytes(), false, files)
            }),
        },
    }
}

/// What a move undo did.
enum MoveUndo {
    /// The entry is back where it came from, and what it replaced is back;
    /// holds the files written.
    MovedBack(usize),
    /// The moved entry was gone; only what it replaced was put back.
    OnlyReplaced(usize),
}

/// Put back at the free place `path` what a move replaced there. Returns the
/// files written.
fn put_back(path: &Path, replaced: &Replaced) -> std::io::Result<usize> {
    use super::safe_io::Entry as At;
    match replaced {
        Replaced::File { bytes, mode } => {
            super::safe_io::write_new_exact(path, bytes, *mode)?;
            Ok(1)
        }
        Replaced::EmptyDir { mode } => {
            let dir = At::open(path)?;
            if !dir.make_dir()? {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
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
}

/// Move the entry at `path` back to `m.from`, then put back what the move
/// replaced. All or nothing: when that cannot be put back, the entry returns
/// to `path`. While undo holds what the move replaced, it is never dropped: an
/// undo that cannot move the entry back is kept, and once the moved entry is
/// gone from `path`, what it replaced is put back there.
fn restore_move(path: &Path, m: &Move) -> Result<MoveUndo, Refusal> {
    use super::safe_io::Entry as At;
    use std::io::ErrorKind::NotFound;
    let failed =
        |p: &Path, e: std::io::Error| Refusal::Keep(format!("undo failed: {}: {e}", p.display()));
    let held = m.replaced.held();
    // Kept while undo holds what the move replaced, dropped otherwise.
    let refuse = |why: String| {
        if held {
            Refusal::Keep(format!(
                "{why}; move {} away first, and undo puts back what the move replaced",
                path.display()
            ))
        } else {
            Refusal::Drop(why)
        }
    };
    let here = At::open(path).map_err(|e| failed(path, e))?;
    match here.meta() {
        Ok(meta) if meta.id == m.id => {}
        Ok(_) => {
            return Err(refuse(format!(
                "undo refused: {} is no longer the entry that was moved there",
                path.display()
            )))
        }
        Err(e) if e.kind() == NotFound && held => {
            gate(super::fs::check_restore(path, false))?;
            return put_back(path, &m.replaced)
                .map(MoveUndo::OnlyReplaced)
                .map_err(|e| {
                    Refusal::Keep(format!(
                        "putting back what the move replaced at {} failed: {e}",
                        path.display()
                    ))
                });
        }
        Err(e) if e.kind() == NotFound => {
            return Err(Refusal::Drop(format!(
                "undo refused: the entry moved to {} is gone",
                path.display()
            )))
        }
        Err(e) => return Err(failed(path, e)),
    }
    if m.from_parent.is_some() && canonical_parent_of(&m.from) != m.from_parent {
        return Err(refuse(format!(
            "undo refused: parent directory of {} changed since snapshot, so {} cannot \
             go back there",
            m.from.display(),
            path.display()
        )));
    }
    let there = At::open(&m.from).map_err(|e| failed(&m.from, e))?;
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
    // The entry leaves `path` and goes to `m.from`, and what it replaced
    // comes back at `path`: each place passes the gates, together they
    // complete no git directory, and the move back passes the checks
    // `move_path` gives the same move.
    gate(super::fs::check_restore_move(path, &m.from))?;
    here.rename_to(&there, same)
        .map_err(|e| Refusal::Keep(format!("moving {} back failed: {e}", path.display())))?;
    // Whatever this makes is removed again when it fails.
    put_back(path, &m.replaced)
        .map(MoveUndo::MovedBack)
        .map_err(|e| match there.rename_to(&here, false) {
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

    /// An undo writes only where the file tools may write: the workspace.
    fn workspace_at(root: &Path) {
        crate::agent::workspace::set_root_for_tests(Some(root.to_string_lossy().into())).unwrap();
    }

    #[test]
    fn undo_restores_prior_bytes() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        workspace_at(&root);
        let p = root.join("a.txt");
        std::fs::write(&p, b"hello").unwrap();
        capture(&p, "test");
        std::fs::write(&p, b"world").unwrap();
        let r = undo_last().unwrap();
        assert_eq!(r.restored_bytes, b"hello".len());
        assert_eq!(std::fs::read(&p).unwrap(), b"hello");
        crate::agent::workspace::set_root_for_tests(None).unwrap();
    }

    /// Undo reverts the entry that was shown, and nothing when a newer change
    /// was recorded since.
    #[test]
    fn undo_reverts_only_the_entry_that_was_shown() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        workspace_at(&root);
        let (a, b) = (root.join("a.txt"), root.join("b.txt"));
        std::fs::write(&a, b"a1").unwrap();
        capture(&a, "test");
        std::fs::write(&a, b"a2").unwrap();
        let shown = list_undo()[0].id;
        std::fs::write(&b, b"b1").unwrap();
        capture(&b, "test");
        std::fs::write(&b, b"b2").unwrap();
        let err = undo_newest(shown).err().unwrap();
        assert!(err.contains("nothing was undone"), "{err}");
        assert_eq!(std::fs::read(&b).unwrap(), b"b2");
        assert_eq!(list_undo().len(), 2);
        let newest = list_undo()[0].id;
        assert_ne!(newest, shown);
        undo_newest(newest).unwrap();
        assert_eq!(std::fs::read(&b).unwrap(), b"b1");
        let r = undo_newest(shown).unwrap();
        assert_eq!(r.path, a.to_string_lossy());
        assert_eq!(std::fs::read(&a).unwrap(), b"a1");
        assert!(undo_newest(shown).is_err());
        crate::agent::workspace::set_root_for_tests(None).unwrap();
    }

    #[test]
    fn undo_deletes_created_file() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        workspace_at(&root);
        let p = root.join("new.txt");
        capture(&p, "test"); // file doesn't exist → records Absent
        std::fs::write(&p, b"created").unwrap();
        let r = undo_last().unwrap();
        assert!(r.was_absent);
        assert!(!p.exists());
        crate::agent::workspace::set_root_for_tests(None).unwrap();
    }

    #[test]
    fn a_change_too_large_to_keep_is_not_skipped_over_by_undo() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        workspace_at(&root);
        let (small, big) = (root.join("small"), root.join("big"));
        std::fs::write(&small, b"old").unwrap();
        capture(&small, "test");
        std::fs::write(&small, b"new").unwrap();
        std::fs::write(&big, vec![0u8; MAX_PER_ENTRY_BYTES + 1]).unwrap();
        capture(&big, "test");
        let first = undo_last();
        let after_first = std::fs::read(&small).unwrap();
        let second = undo_last();
        crate::agent::workspace::set_root_for_tests(None).unwrap();
        assert!(first.err().is_some_and(|e| e.contains("larger than")));
        assert_eq!(after_first, b"new");
        second.unwrap();
        assert_eq!(std::fs::read(&small).unwrap(), b"old");
    }

    #[test]
    fn undo_keeps_what_a_missing_folder_or_an_unwritable_file_needs() {
        use std::os::unix::fs::PermissionsExt as _;
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        workspace_at(&root);
        let file = root.join("d/a");
        std::fs::create_dir(root.join("d")).unwrap();
        std::fs::write(&file, b"old").unwrap();
        capture(&file, "test");
        std::fs::write(&file, b"new").unwrap();
        std::fs::rename(root.join("d"), root.join("gone")).unwrap();
        let missing = undo_last();
        std::fs::rename(root.join("gone"), root.join("d")).unwrap();
        let back = undo_last();
        // A snapshot of a file that was then never written.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
        capture(&file, "test");
        let unwritten = undo_last();
        capture(&file, "test");
        discard_if_unchanged(&file);
        let left = list_undo().len();
        crate::agent::workspace::set_root_for_tests(None).unwrap();
        assert!(missing.err().is_some_and(|e| e.contains("kept")));
        back.unwrap();
        unwritten.unwrap();
        assert_eq!(left, 0);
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
        assert!(snap.restore(&root, false).is_err());
        assert!(std::fs::symlink_metadata(&root).is_err());
    }

    fn mode_of(p: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::symlink_metadata(p).unwrap().permissions().mode() & 0o777
    }

    /// Restoring into a folder that is still there writes only what is
    /// missing: files and folders still there are left exactly as they are,
    /// and a failure removes only what the restore made.
    #[test]
    fn a_merge_restore_writes_only_what_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap().join("left");
        std::fs::create_dir_all(root.join("kept")).unwrap();
        std::fs::write(root.join("a.txt"), "changed since").unwrap();
        let file = |rel: &str, text: &str| FolderFile {
            rel: rel.into(),
            bytes: text.as_bytes().to_vec(),
            mode: 0o640,
        };
        let snap = FolderSnapshot {
            mode: 0o700,
            dirs: vec![("kept".into(), 0o700), ("gone".into(), 0o750)],
            files: vec![
                file("a.txt", "old a"),
                file("b.txt", "old b"),
                file("gone/c.txt", "old c"),
            ],
            bytes: 15,
        };
        assert_eq!(snap.missing(&root), 3);
        let before = mode_of(&root);
        assert_eq!(snap.restore(&root, true).unwrap(), (2, 10));
        assert_eq!(snap.missing(&root), 0);
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "changed since"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("b.txt")).unwrap(),
            "old b"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("gone/c.txt")).unwrap(),
            "old c"
        );
        assert_eq!(
            mode_of(&root),
            before,
            "a folder still there keeps its bits"
        );
        assert_eq!(mode_of(&root.join("gone")), 0o750);
        assert_eq!(mode_of(&root.join("b.txt")), 0o640);

        // Only what is gone is kept, with the folders that hold it.
        std::fs::remove_file(root.join("gone/c.txt")).unwrap();
        let part = snap.clone().only_missing(&root);
        assert_eq!(part.dirs, vec![(PathBuf::from("gone"), 0o750)]);
        assert_eq!(part.files.len(), 1);
        assert_eq!(part.files[0].rel, PathBuf::from("gone/c.txt"));
        assert_eq!(part.bytes, 5);

        // A failing merge leaves the folder as it was before the restore.
        std::fs::remove_file(root.join("b.txt")).unwrap();
        std::fs::remove_dir_all(root.join("gone")).unwrap();
        let failing = FolderSnapshot {
            files: vec![file("b.txt", "old b"), file("nowhere/d.txt", "d")],
            ..snap.clone()
        };
        assert!(failing.restore(&root, true).is_err());
        assert!(!root.join("b.txt").exists());
        assert!(!root.join("gone").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "changed since"
        );
    }

    /// Restored files get exactly the permission bits they had, whatever the
    /// umask; setuid, setgid and sticky bits are never set.
    #[test]
    fn restored_files_keep_their_exact_permission_bits() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        for (i, mode) in [0o664u32, 0o666, 0o600, 0o755, 0o444, 0o4755]
            .into_iter()
            .enumerate()
        {
            let p = root.join(format!("f{i}"));
            crate::agent::safe_io::write_new_exact(&p, b"x", mode).unwrap();
            assert_eq!(mode_of(&p), mode & 0o777, "{mode:o}");
            assert_eq!(std::fs::read(&p).unwrap(), b"x");
        }
        // An existing file is never replaced.
        let e = crate::agent::safe_io::write_new_exact(&root.join("f0"), b"y", 0o600);
        assert_eq!(e.unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(root.join("f0")).unwrap(), b"x");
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
