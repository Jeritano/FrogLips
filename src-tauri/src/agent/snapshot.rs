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
//! deleting it.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ENTRIES: usize = 50;
const MAX_PER_ENTRY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB

#[derive(Clone)]
enum PriorState {
    Bytes(Vec<u8>),
    Absent,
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
    let canonical_parent = canonical_parent_of(path);
    let mut s = STACK.lock();
    s.push_back(Entry {
        path: path.to_path_buf(),
        prior: PriorState::Bytes(prior_bytes),
        canonical_parent,
        taken_at_ms: now_ms(),
        kind,
    });
    while s.len() > MAX_ENTRIES {
        s.pop_front();
    }
}

/// Record that `path` did not exist before an operation that just created it,
/// so undo removes it. Call only after the create succeeded.
pub fn capture_created(path: &Path, kind: &'static str) {
    let canonical_parent = canonical_parent_of(path);
    let mut s = STACK.lock();
    s.push_back(Entry {
        path: path.to_path_buf(),
        prior: PriorState::Absent,
        canonical_parent,
        taken_at_ms: now_ms(),
        kind,
    });
    while s.len() > MAX_ENTRIES {
        s.pop_front();
    }
}

/// Snapshot the current contents of `path` (or mark it absent) before a
/// mutating operation. Silently no-ops if the file is larger than the
/// per-entry cap so we never block a legitimate large write — the user
/// just loses undo coverage for that one file. `path` must be canonical, as the
/// path gates return it.
pub fn capture(path: &Path, kind: &'static str) {
    let prior = match std::fs::metadata(path) {
        Ok(md) if md.is_file() => {
            if md.len() as usize > MAX_PER_ENTRY_BYTES {
                return;
            }
            match super::safe_io::read(path, MAX_PER_ENTRY_BYTES) {
                Ok(b) if b.len() <= MAX_PER_ENTRY_BYTES => PriorState::Bytes(b),
                _ => return,
            }
        }
        Ok(_) => return, // directory — not a write_file target
        Err(_) => PriorState::Absent,
    };
    let canonical_parent = canonical_parent_of(path);
    let mut s = STACK.lock();
    s.push_back(Entry {
        path: path.to_path_buf(),
        prior,
        canonical_parent,
        taken_at_ms: now_ms(),
        kind,
    });
    while s.len() > MAX_ENTRIES {
        s.pop_front();
    }
}

#[derive(Serialize)]
pub struct UndoEntry {
    pub path: String,
    pub kind: &'static str,
    pub taken_at_ms: u64,
    pub size_bytes: usize,
    pub was_absent: bool,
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
            size_bytes: match &e.prior {
                PriorState::Bytes(b) => b.len(),
                PriorState::Absent => 0,
            },
            was_absent: matches!(e.prior, PriorState::Absent),
        })
        .collect()
}

#[derive(Serialize)]
pub struct UndoResult {
    pub path: String,
    pub kind: &'static str,
    pub restored_bytes: usize,
    pub was_absent: bool,
}

/// Pop the most recent snapshot and restore the file (or delete it if the
/// snapshot recorded the file as absent). Returns the entry that was
/// restored so the caller can surface "Reverted X" to the user.
pub fn undo_last() -> Result<UndoResult, String> {
    let Some(entry) = STACK.lock().pop_back() else {
        return Err("nothing to undo".into());
    };
    let path = entry.path.clone();

    // Audit C2-undo (2026-05-26): re-validate the parent directory canonical
    // matches what we saw at capture time. If the parent has been swapped
    // for a symlink (or replaced wholesale) between capture and undo, refuse
    // the restore.
    if let Some(captured_parent) = &entry.canonical_parent {
        let now_parent = canonical_parent_of(&path);
        if now_parent.as_ref() != Some(captured_parent) {
            return Err(format!(
                "undo refused: parent directory of {} changed since snapshot",
                path.display()
            ));
        }
    }

    // Also re-validate against the current workspace root if one is set.
    // `agent_set_workspace` calls `clear()` on change so under normal flow
    // every entry's path is already inside the current root, but a malicious
    // mutation of STACK from a renderer-side IPC would bypass that gate. The
    // assertion here is a defense-in-depth backstop.
    // An unavailable workspace refuses the undo rather than skipping the check.
    if let Some(ws) = crate::agent::workspace::chosen_root()? {
        if !path.starts_with(&ws) {
            return Err("undo refused: target is outside current workspace".into());
        }
    }

    let removes = matches!(entry.prior, PriorState::Absent);
    super::fs::check_restore(&path, removes).map_err(|e| format!("undo refused: {e}"))?;

    match entry.prior {
        PriorState::Bytes(bytes) => {
            // `safe_io` refuses a symlink swapped in since the snapshot, so the
            // bytes can only go back to the file they came from.
            super::safe_io::write(&path, &bytes, false, 0o666)
                .map_err(|e| format!("restore write failed: {e}"))?;
            Ok(UndoResult {
                path: path.to_string_lossy().into_owned(),
                kind: entry.kind,
                restored_bytes: bytes.len(),
                was_absent: false,
            })
        }
        PriorState::Absent => {
            // File didn't exist before the captured edit — undoing the
            // create means deleting it. Ignore not-found in case the user
            // already removed it manually.
            match super::safe_io::Entry::open(&path).and_then(|e| e.remove_file()) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("restore delete failed: {e}")),
            }
            Ok(UndoResult {
                path: path.to_string_lossy().into_owned(),
                kind: entry.kind,
                restored_bytes: 0,
                was_absent: true,
            })
        }
    }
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

    #[test]
    fn undo_empty_errors() {
        let _g = TEST_LOCK.lock();
        let _ws = crate::agent::workspace::WS_TEST_LOCK.lock();
        clear();
        let r = undo_last();
        assert!(r.is_err());
    }
}
