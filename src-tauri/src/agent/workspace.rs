//! The process-wide agent workspace root and the runs that depend on it.
//!
//! Every agent filesystem command resolves user paths against ONE shared root,
//! so the root must not move while any run is in flight. The root and the set
//! of live runs therefore sit behind a single lock: a run can never begin
//! between "is anything running?" and "switch the folder".
//!
//! A root that was configured but cannot be reached (folder moved, disk not
//! mounted) is its own state. It is not the same as "never configured": the
//! agent gets no filesystem reach at all until the folder is back or the user
//! picks another one.

use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::util::expand_home;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Root {
    /// The user never chose a folder: the home folder is the boundary.
    Unset,
    /// Canonical path of the chosen folder.
    Set(PathBuf),
    /// A folder is configured but could not be opened.
    Unavailable { configured: String, reason: String },
}

impl Root {
    fn display(&self) -> Option<String> {
        match self {
            Root::Set(p) => Some(p.to_string_lossy().into_owned()),
            _ => None,
        }
    }

    fn describe(&self) -> String {
        match self {
            Root::Unset => "(home default)".into(),
            Root::Set(p) => p.to_string_lossy().into_owned(),
            Root::Unavailable { configured, .. } => format!("{configured} (unavailable)"),
        }
    }
}

/// What a caller needs to know about the workspace right now.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceStatus {
    /// Canonical root in force, or `None` when none was chosen (home folder)
    /// or when the configured one is unavailable.
    pub workspace_root: Option<String>,
    /// The configured folder, when it cannot be reached.
    pub unavailable: Option<String>,
}

/// Handed out by [`run_begin`]; `token` ends exactly this run.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct RunLease {
    pub token: String,
    pub workspace_root: Option<String>,
    pub unavailable: Option<String>,
}

/// Where a run was started: the window, and the page load inside it.
struct Owner {
    window: String,
    page: String,
}

struct State {
    root: Root,
    /// Run token → the page that started it.
    runs: Option<HashMap<String, Owner>>,
    next_run: u64,
}

static STATE: Mutex<State> = Mutex::new(State {
    root: Root::Unset,
    runs: None,
    next_run: 1,
});

impl State {
    fn run_count(&self) -> usize {
        self.runs.as_ref().map_or(0, HashMap::len)
    }

    /// Re-open an unavailable folder once it is reachable again. Skipped while
    /// a run is active, so the root never changes under one. Returns whether
    /// the folder came back.
    fn retry_restore(&mut self) -> bool {
        if self.run_count() > 0 {
            return false;
        }
        if let Root::Unavailable { configured, .. } = &self.root {
            if let Ok(Some(p)) = normalize_workspace_arg(Some(configured)) {
                self.root = Root::Set(p);
                crate::health::clear("workspace");
                return true;
            }
        }
        false
    }

    fn status(&self) -> WorkspaceStatus {
        WorkspaceStatus {
            workspace_root: self.root.display(),
            unavailable: match &self.root {
                Root::Unavailable { configured, .. } => Some(configured.clone()),
                _ => None,
            },
        }
    }

    fn begin(&mut self, window: &str, page: &str) -> RunLease {
        let token = format!("run-{}", self.next_run);
        self.next_run += 1;
        self.runs.get_or_insert_with(HashMap::new).insert(
            token.clone(),
            Owner {
                window: window.to_string(),
                page: page.to_string(),
            },
        );
        let WorkspaceStatus {
            workspace_root,
            unavailable,
        } = self.status();
        RunLease {
            token,
            workspace_root,
            unavailable,
        }
    }

    fn end(&mut self, token: &str) -> bool {
        self.runs
            .as_mut()
            .is_some_and(|r| r.remove(token).is_some())
    }

    /// Drop the runs of `window`, except those started by page `keep`.
    fn release_window(&mut self, window: &str, keep: Option<&str>) -> usize {
        let before = self.run_count();
        if let Some(runs) = self.runs.as_mut() {
            runs.retain(|_, o| o.window != window || keep == Some(o.page.as_str()));
        }
        before - self.run_count()
    }

    /// Switch to `next` unless a run is using a different root. Returns whether
    /// the root actually changed.
    fn change(&mut self, next: Root) -> Result<bool, String> {
        if next == self.root {
            return Ok(false);
        }
        let active = self.run_count();
        if active > 0 {
            return Err(format!(
                "cannot change the workspace root while {active} agent run(s) are in flight. \
                 The requested root ({}) differs from the root those runs are using ({}). \
                 Stop or finish the in-flight run(s) first.",
                next.describe(),
                self.root.describe(),
            ));
        }
        self.root = next;
        Ok(true)
    }
}

/// Canonical form of a workspace argument. `None`/blank means "no folder chosen".
fn normalize_workspace_arg(path: Option<&str>) -> Result<Option<PathBuf>, String> {
    match path {
        None => Ok(None),
        Some(p) if p.trim().is_empty() => Ok(None),
        Some(p) => {
            let expanded = expand_home(p).map_err(|e| e.to_string())?;
            let canon = std::fs::canonicalize(&expanded)
                .map_err(|e| format!("workspace root invalid: {e}"))?;
            if !canon.is_dir() {
                return Err("workspace root must be a directory".into());
            }
            // The data volume as a whole holds everything under `/`.
            let data = Path::new("/System/Volumes/Data");
            if crate::security_manifest::path_under(&canon, data)
                && crate::security_manifest::path_under(data, &canon)
            {
                return Ok(Some(PathBuf::from("/")));
            }
            Ok(Some(crate::security_manifest::without_data_volume_prefix(
                &canon,
            )))
        }
    }
}

/// Called with the new status whenever an unavailable folder comes back on
/// its own, so every window can show it.
static ON_RESTORE: std::sync::OnceLock<Box<dyn Fn(WorkspaceStatus) + Send + Sync>> =
    std::sync::OnceLock::new();

/// Register the listener for [`ON_RESTORE`]. Only the first call takes effect.
pub fn on_restore(f: impl Fn(WorkspaceStatus) + Send + Sync + 'static) {
    let _ = ON_RESTORE.set(Box::new(f));
}

/// Retry an unavailable folder, then read `f` under the same lock. The
/// listener runs after the lock is released.
fn with_restored<T>(f: impl FnOnce(&mut State) -> T) -> T {
    let (out, restored) = {
        let mut st = STATE.lock();
        let restored = st.retry_restore();
        (f(&mut st), restored.then(|| st.status()))
    };
    if let (Some(status), Some(notify)) = (restored, ON_RESTORE.get()) {
        notify(status);
    }
    out
}

/// Mark an agent run as started by page `page` of `window`. The root in the
/// returned lease stays in force until [`run_end`] is called with its token.
pub fn run_begin(window: &str, page: &str) -> RunLease {
    with_restored(|st| st.begin(window, page))
}

/// End one run. Returns `false` for an unknown token, so an unbalanced call can
/// never release someone else's run.
pub fn run_end(token: &str) -> bool {
    STATE.lock().end(token)
}

/// Drop every run started by `window` (window closed). Runs in other windows
/// keep their hold on the workspace.
pub fn release_window_runs(window: &str) -> usize {
    STATE.lock().release_window(window, None)
}

/// Drop the runs that earlier page loads of `window` left behind (reload or
/// webview crash). Runs started by `page`, the live one, are kept.
pub fn release_earlier_page_runs(window: &str, page: &str) -> usize {
    STATE.lock().release_window(window, Some(page))
}

pub struct WorkspaceChange {
    pub root: Option<String>,
    pub changed: bool,
}

/// Set (or clear) the workspace root. Refused while a run is using another one.
pub fn change_workspace_root(path: Option<&str>) -> Result<WorkspaceChange, String> {
    let next = normalize_workspace_arg(path)?.map_or(Root::Unset, Root::Set);
    let root = next.display();
    let changed = STATE.lock().change(next)?;
    Ok(WorkspaceChange { root, changed })
}

/// Apply the saved root at startup. A folder that cannot be opened is recorded
/// as unavailable instead of widening the agent's reach to the home folder.
pub fn restore_workspace_root(saved: &str) -> Result<Option<String>, String> {
    match normalize_workspace_arg(Some(saved)) {
        Ok(p) => {
            let root = p.map_or(Root::Unset, Root::Set);
            let display = root.display();
            STATE.lock().root = root;
            Ok(display)
        }
        Err(reason) => {
            STATE.lock().root = Root::Unavailable {
                configured: saved.to_string(),
                reason: reason.clone(),
            };
            Err(reason)
        }
    }
}

pub fn workspace_status() -> WorkspaceStatus {
    with_restored(|st| st.status())
}

pub fn get_workspace_root() -> Option<String> {
    workspace_status().workspace_root
}

/// The chosen root, `None` when no folder was ever chosen, or an error when the
/// configured folder is unavailable. Callers must not substitute a default for
/// the error case.
pub(super) fn chosen_root() -> Result<Option<PathBuf>, String> {
    match &STATE.lock().root {
        Root::Unset => Ok(None),
        Root::Set(p) => Ok(Some(p.clone())),
        Root::Unavailable { configured, reason } => Err(unavailable_message(configured, reason)),
    }
}

fn unavailable_message(configured: &str, reason: &str) -> String {
    format!(
        "the workspace folder {configured} is not available ({reason}). \
         Reconnect it or choose another folder in Agent settings."
    )
}

/// The boundary for every agent path: the chosen root, else the home folder.
/// `None` means nothing is reachable.
pub(super) fn boundary_root() -> Option<PathBuf> {
    match chosen_root() {
        Ok(Some(p)) => Some(p),
        Ok(None) => dirs::home_dir(),
        Err(_) => None,
    }
}

/// Inside the workspace boundary. A home-wide boundary leaves out the home
/// folder's settings area (see `fs::excluded_from_home_wide_root`).
pub(super) fn within_workspace(p: &Path) -> bool {
    let p = &crate::security_manifest::without_data_volume_prefix(p);
    // Names compared the way the volume holding them does: on
    // case-insensitive APFS a plain `starts_with` could disagree with the
    // denylist about path identity, and on a case-sensitive volume a folder
    // spelled in another case is another folder.
    boundary_root().is_some_and(|root| {
        super::fs::path_starts_with_on_disk(p, &root)
            && !super::fs::excluded_from_home_wide_root(&root, p)
    })
}

/// Tests share this process-wide state; take the lock before touching it.
#[cfg(test)]
pub(crate) static WS_TEST_LOCK: Mutex<()> = Mutex::new(());

/// Set (or clear) the root from a test. Same path as the settings command.
#[cfg(test)]
pub(crate) fn set_root_for_tests(path: Option<String>) -> Result<Option<String>, String> {
    change_workspace_root(path.as_deref()).map(|c| c.root)
}

/// Reset to "no folder chosen, nothing running".
#[cfg(test)]
pub(crate) fn reset_for_tests() {
    let mut st = STATE.lock();
    st.root = Root::Unset;
    st.runs = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Clean;
    impl Drop for Clean {
        fn drop(&mut self) {
            reset_for_tests();
        }
    }

    fn dir() -> (tempfile::TempDir, String) {
        let d = tempfile::tempdir().unwrap();
        let canon = std::fs::canonicalize(d.path()).unwrap();
        let s = canon.to_string_lossy().into_owned();
        (d, s)
    }

    #[test]
    fn root_is_pinned_while_a_run_is_active() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let (_a, a) = dir();
        let (_b, b) = dir();
        change_workspace_root(Some(&a)).unwrap();

        let lease = run_begin("main", "page-1");
        assert_eq!(lease.workspace_root.as_deref(), Some(a.as_str()));

        // Re-selecting the same folder is fine, another one is not.
        assert!(!change_workspace_root(Some(&a)).unwrap().changed);
        let err = change_workspace_root(Some(&b)).err().unwrap();
        assert!(err.contains("in flight"), "{err}");
        assert!(change_workspace_root(None).is_err());
        assert_eq!(get_workspace_root().as_deref(), Some(a.as_str()));

        assert!(run_end(&lease.token));
        assert!(change_workspace_root(Some(&b)).unwrap().changed);
        assert_eq!(get_workspace_root().as_deref(), Some(b.as_str()));
    }

    #[test]
    fn ending_one_run_keeps_the_others_protected() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let (_b, b) = dir();
        let first = run_begin("main", "page-1");
        let second = run_begin("main", "page-1");
        assert!(run_end(&first.token));
        // Ending the same run twice, or an unknown one, releases nothing.
        assert!(!run_end(&first.token));
        assert!(!run_end("run-unknown"));
        assert!(change_workspace_root(Some(&b)).is_err());
        assert!(run_end(&second.token));
        assert!(change_workspace_root(Some(&b)).is_ok());
    }

    #[test]
    fn releasing_a_window_drops_only_its_own_runs() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let (_b, b) = dir();
        let _leaked = run_begin("main", "page-1");
        let detached = run_begin("conv-7", "page-1");
        assert_eq!(release_window_runs("main"), 1);
        assert!(change_workspace_root(Some(&b)).is_err());
        assert!(run_end(&detached.token));
        assert_eq!(release_window_runs("main"), 0);
        assert!(change_workspace_root(Some(&b)).is_ok());
    }

    #[test]
    fn a_page_keeps_its_own_runs_and_drops_those_of_earlier_loads() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let (_b, b) = dir();
        let stale = run_begin("main", "page-1");
        let live = run_begin("main", "page-2");
        let other = run_begin("conv-7", "page-1");

        // The live page resetting itself (a remount, not a reload) keeps its run.
        assert_eq!(release_earlier_page_runs("main", "page-2"), 1);
        assert_eq!(release_earlier_page_runs("main", "page-2"), 0);
        assert!(!run_end(&stale.token));
        assert!(change_workspace_root(Some(&b)).is_err());

        assert!(run_end(&live.token));
        assert!(change_workspace_root(Some(&b)).is_err());
        assert!(run_end(&other.token));
        assert!(change_workspace_root(Some(&b)).is_ok());
    }

    #[test]
    fn unavailable_root_grants_no_reach_until_it_returns() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let (parent, base) = dir();
        let project = format!("{base}/project");
        assert!(restore_workspace_root(&project).is_err());

        let home = dirs::home_dir().unwrap();
        assert!(!within_workspace(&home));
        assert!(chosen_root().unwrap_err().contains("not available"));
        let st = workspace_status();
        assert_eq!(st.workspace_root, None);
        assert_eq!(st.unavailable.as_deref(), Some(project.as_str()));

        // A run that began without the folder never gains it half-way.
        let lease = run_begin("main", "page-1");
        assert_eq!(lease.unavailable.as_deref(), Some(project.as_str()));
        std::fs::create_dir(parent.path().join("project")).unwrap();
        assert!(workspace_status().unavailable.is_some());
        assert!(run_end(&lease.token));

        assert_eq!(get_workspace_root().as_deref(), Some(project.as_str()));
        assert!(within_workspace(&PathBuf::from(format!("{project}/a.txt"))));
        assert!(!within_workspace(&home));
    }

    #[test]
    fn a_folder_that_comes_back_is_announced() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        static SEEN: Mutex<Vec<WorkspaceStatus>> = Mutex::new(Vec::new());
        on_restore(|st| SEEN.lock().push(st));
        SEEN.lock().clear();

        let (parent, base) = dir();
        let project = format!("{base}/project");
        assert!(restore_workspace_root(&project).is_err());
        assert!(workspace_status().unavailable.is_some());
        assert!(SEEN.lock().is_empty());

        std::fs::create_dir(parent.path().join("project")).unwrap();
        let lease = run_begin("main", "page-1");
        assert_eq!(lease.workspace_root.as_deref(), Some(project.as_str()));
        assert!(run_end(&lease.token));
        let seen = SEEN.lock().clone();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert_eq!(seen[0].workspace_root.as_deref(), Some(project.as_str()));
        assert_eq!(seen[0].unavailable, None);
    }

    #[test]
    fn no_folder_chosen_means_home() {
        let _g = WS_TEST_LOCK.lock();
        let _c = Clean;
        reset_for_tests();
        let home = dirs::home_dir().unwrap();
        assert!(within_workspace(&home.join("notes.txt")));
        assert_eq!(
            workspace_status(),
            WorkspaceStatus {
                workspace_root: None,
                unavailable: None
            }
        );
    }
}
