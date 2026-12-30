//! Fire-and-forget background task queue.
//!
//! Each task is a `run_shell` invocation that runs detached from the agent
//! loop. The agent gets a task_id immediately; later calls to task_status /
//! task_result / task_cancel let it (or the user) inspect or cancel.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::oneshot;

use crate::agent::shell::{run_shell_in_background, Granted, SHELL_TIMEOUT_MAX_SECS};
use crate::agent::{ShellOpts, ShellResult};

#[derive(Clone, Copy, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Pending,
    Running,
    Done,
    Cancelled,
    Failed,
}

#[derive(Serialize, Clone)]
pub struct TaskInfo {
    pub id: String,
    pub command: String,
    pub status: TaskStatus,
    pub created_at: u64,
    pub finished_at: Option<u64>,
    pub result: Option<ShellResult>,
    pub error: Option<String>,
}

struct TaskEntry {
    info: TaskInfo,
    cancel: Option<oneshot::Sender<()>>,
}

static TASKS: Lazy<Mutex<HashMap<String, Arc<Mutex<TaskEntry>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

const MAX_CONCURRENT_TASKS: usize = 32;
/// A task that has stayed `Pending` this long never reached `Running` (its
/// spawned future didn't run) — `prune` reclaims it so the slot isn't leaked
/// against the concurrency cap. Generous vs the ~instant real Pending→Running.
const STUCK_PENDING_SECS: u64 = 120;

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_id() -> String {
    format!("task-{:x}-{:x}", crate::util::now_nanos(), rand_seed())
}

fn rand_seed() -> u32 {
    // Cheap, not cryptographic — only used to avoid collisions on same-nanosecond
    // calls. L13: the old const 0xdead_beef seed was IDENTICAL on every thread,
    // so two threads' first calls produced the same value at the same nanosecond
    // → colliding task ids → map.insert silently overwrote a live entry. Seed
    // per-thread-unique (mixing nanos) on first use; xorshift then advances it
    // per call so consecutive ids on one thread never repeat.
    use std::cell::Cell;
    thread_local!(static SEED: Cell<u32> = const { Cell::new(0) });
    SEED.with(|s| {
        if s.get() == 0 {
            let init = (crate::util::now_nanos() as u32) ^ 0x9e37_79b9;
            s.set(if init == 0 { 1 } else { init });
        }
        crate::util::xorshift(s)
    })
}

/// Opportunistic auto-prune budget. TASKS never shrank on
/// its own; a long session that fires many background commands leaked
/// `TaskEntry`s forever (the map row stayed even after the task reached a
/// terminal state). Run on every `create` call so the worst case is
/// "next task you start cleans up the previous ones." 30-minute window is
/// long enough that diagnostic introspection (`task_status`/`task_list`)
/// still sees recent runs.
const AUTO_PRUNE_AFTER_SECS: u64 = 30 * 60;

/// How long a background task that no person approved in the approval
/// dialog may run: as long as the longest command, so a run no one watches
/// (approved automatically, scheduled, unattended or remote) can't leave a
/// process running long after it ends.
pub(crate) const UNASKED_TASK_LIMIT_SECS: u64 = SHELL_TIMEOUT_MAX_SECS;

/// The time limit of a task: none when a person approved it in the dialog.
fn task_limit(asked: bool) -> Option<u64> {
    (!asked).then_some(UNASKED_TASK_LIMIT_SECS)
}

/// Start `command` in the background in `cwd`. `asked` is set only when a
/// person approved this exact command in the approval dialog (see
/// [`ShellOpts::asked`]), `granted` what they let it use besides. A
/// task a person approved runs until it ends or is cancelled, any other for
/// at most [`UNASKED_TASK_LIMIT_SECS`].
pub fn create(
    command: String,
    cwd: Option<String>,
    asked: bool,
    granted: Granted,
    full_access: bool,
) -> Result<TaskInfo, String> {
    let limit = task_limit(asked || full_access);
    create_with_limit(command, cwd, asked, granted, full_access, limit)
}

fn create_with_limit(
    command: String,
    cwd: Option<String>,
    asked: bool,
    granted: Granted,
    full_access: bool,
    limit: Option<u64>,
) -> Result<TaskInfo, String> {
    // Opportunistic auto-prune of long-completed tasks before we count
    // against the cap. Best-effort; no error path matters here.
    let _ = prune(AUTO_PRUNE_AFTER_SECS);
    let id = random_id();
    let info = TaskInfo {
        id: id.clone(),
        command: command.clone(),
        status: TaskStatus::Pending,
        created_at: now_unix(),
        finished_at: None,
        result: None,
        error: None,
    };
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let entry = Arc::new(Mutex::new(TaskEntry {
        info,
        cancel: Some(cancel_tx),
    }));
    let entry_for_task = entry.clone();
    let id_for_task = id.clone();
    let cmd_for_task = command;
    let cwd_for_task = cwd;
    // Crash fix (0.11.0 prod crash report 2BED87A8-FA96-...):
    // `task_create` is registered as a sync `#[tauri::command]` so it runs
    // on the main thread without a tokio runtime context. `tokio::spawn`
    // panics outside a runtime → abort() → SIGABRT crash on the very
    // first agent `task_create` call. Use `tauri::async_runtime::spawn`
    // instead — it's a thin wrapper that grabs Tauri's managed runtime
    // handle and works from both sync and async command contexts.
    // Reserve a slot under the TASKS guard BEFORE spawning, so a burst can
    // never momentarily start more than MAX_CONCURRENT_TASKS children (the old
    // order spawned first then rolled back over-cap — a brief real overshoot).
    {
        let mut map = TASKS.lock();
        // Count only non-terminal tasks — terminal entries linger until pruned
        // and must not count against the concurrency cap.
        let active = map
            .values()
            .filter(|e| {
                !matches!(
                    e.lock().info.status,
                    TaskStatus::Done | TaskStatus::Failed | TaskStatus::Cancelled
                )
            })
            .count();
        if active >= MAX_CONCURRENT_TASKS {
            return Err(format!(
                "task queue full ({MAX_CONCURRENT_TASKS} active) — cancel finished ones first"
            ));
        }
        map.insert(id, entry.clone());
    }
    let info = entry.lock().info.clone();
    drop(tauri::async_runtime::spawn(async move {
        // Flip to Running
        entry_for_task.lock().info.status = TaskStatus::Running;

        // Background tasks have no one to ask, so they never run unsandboxed.
        let opts = ShellOpts {
            read_only: None,
            full_access: full_access.then_some(true),
            cwd: cwd_for_task,
            env: None,
            timeout_secs: None,
            allow_unsandboxed: None,
            asked: asked.then_some(true),
            use_ollama: granted.ollama.then_some(true),
            use_mac: granted.mac.then_some(true),
        };
        // It runs until its command ends, is cancelled or reaches `limit`,
        // and stops when the app quits.
        let work = run_shell_in_background(cmd_for_task, Some(opts), id_for_task.clone(), limit);
        tokio::select! {
            r = work => {
                let mut e = entry_for_task.lock();
                e.info.finished_at = Some(now_unix());
                match r {
                    Ok(res) => { e.info.status = TaskStatus::Done; e.info.result = Some(res); }
                    Err(err) => { e.info.status = TaskStatus::Failed; e.info.error = Some(err); }
                }
            }
            _ = cancel_rx => {
                let mut e = entry_for_task.lock();
                e.info.status = TaskStatus::Cancelled;
                e.info.finished_at = Some(now_unix());
                // Forward cancellation to the run_shell handle (op_id == task id).
                crate::agent::cancel_shell(id_for_task.clone());
            }
        }
    }));
    Ok(info)
}

pub fn status(id: &str) -> Option<TaskInfo> {
    TASKS.lock().get(id).map(|e| e.lock().info.clone())
}

pub fn list() -> Vec<TaskInfo> {
    TASKS
        .lock()
        .values()
        .map(|e| e.lock().info.clone())
        .collect()
}

pub fn cancel(id: &str) -> Result<(), String> {
    let entry = TASKS
        .lock()
        .get(id)
        .cloned()
        .ok_or_else(|| format!("no task {id}"))?;
    let mut g = entry.lock();
    if matches!(
        g.info.status,
        TaskStatus::Done | TaskStatus::Failed | TaskStatus::Cancelled
    ) {
        return Ok(()); // already terminal
    }
    if let Some(tx) = g.cancel.take() {
        let _ = tx.send(());
    }
    Ok(())
}

/// Drop terminal-state tasks older than `older_than_secs` seconds.
pub fn prune(older_than_secs: u64) -> usize {
    let now = now_unix();
    let mut to_remove = Vec::new();
    let map = TASKS.lock();
    for (id, entry) in map.iter() {
        // Read only the two scalar fields under the inner lock instead
        // of cloning the whole TaskInfo (which carries captured stdout/stderr).
        let g = entry.lock();
        let finished = matches!(
            g.info.status,
            TaskStatus::Done | TaskStatus::Failed | TaskStatus::Cancelled
        );
        let finished_at = g.info.finished_at;
        // A slot reserved as Pending flips to Running in the spawned
        // future's first line (~instant). One stuck Pending far past that means
        // the future never ran (runtime torn down at spawn) — reclaim it so it
        // doesn't count against MAX_CONCURRENT_TASKS forever.
        let stuck_pending = matches!(g.info.status, TaskStatus::Pending)
            && now.saturating_sub(g.info.created_at) >= older_than_secs.max(STUCK_PENDING_SECS);
        drop(g);
        if stuck_pending {
            to_remove.push(id.clone());
        } else if finished {
            if let Some(t) = finished_at {
                if now.saturating_sub(t) >= older_than_secs {
                    to_remove.push(id.clone());
                }
            }
        }
    }
    drop(map);
    let mut map = TASKS.lock();
    let n = to_remove.len();
    for id in to_remove {
        map.remove(&id);
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;
    // TASKS is process-global — serialize so tests don't collide with each
    // other or with any side-effect from create() in production code paths.
    static TEST_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

    /// Helper: synthesize a terminal-state TaskEntry directly in the map
    /// without spawning a shell. Used by prune tests so we don't depend
    /// on a Tokio runtime or actually run a command.
    fn seed_terminal(id: &str, finished_at: u64, status: TaskStatus) {
        let entry = std::sync::Arc::new(parking_lot::Mutex::new(TaskEntry {
            info: TaskInfo {
                id: id.to_string(),
                command: "echo synthetic".to_string(),
                status,
                created_at: 0,
                finished_at: Some(finished_at),
                result: None,
                error: None,
            },
            cancel: None,
        }));
        TASKS.lock().insert(id.to_string(), entry);
    }

    fn clear_tasks() {
        TASKS.lock().clear();
    }

    #[test]
    fn prune_drops_old_terminal_tasks_only() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        let now = now_unix();
        seed_terminal("old-done", now - 3600, TaskStatus::Done);
        seed_terminal("recent-done", now, TaskStatus::Done);
        seed_terminal("old-failed", now - 3600, TaskStatus::Failed);

        // older_than_secs=600 → "old-*" drop (3600 >= 600), "recent-done" stays.
        let dropped = prune(600);
        assert_eq!(dropped, 2);
        assert!(status("old-done").is_none());
        assert!(status("old-failed").is_none());
        assert!(status("recent-done").is_some());

        clear_tasks();
    }

    #[test]
    fn prune_keeps_pending_or_running_regardless_of_age() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        let now = now_unix();
        // Synthesize a "running" task with no finished_at — must be untouched.
        let entry = std::sync::Arc::new(parking_lot::Mutex::new(TaskEntry {
            info: TaskInfo {
                id: "running".into(),
                command: "loop".into(),
                status: TaskStatus::Running,
                created_at: now - 7200,
                finished_at: None,
                result: None,
                error: None,
            },
            cancel: None,
        }));
        TASKS.lock().insert("running".into(), entry);

        seed_terminal("done-old", now - 7200, TaskStatus::Done);
        let dropped = prune(60);
        // Only the terminal task should drop; the running one survives.
        assert_eq!(dropped, 1);
        assert!(status("running").is_some());
        assert!(status("done-old").is_none());

        clear_tasks();
    }

    #[test]
    fn status_of_unknown_id_is_none() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        assert!(status("never-existed").is_none());
    }

    #[test]
    fn cancel_on_terminal_is_idempotent_ok() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        let now = now_unix();
        seed_terminal("already-done", now, TaskStatus::Done);
        // Cancel on a terminal task returns Ok(()) without flipping state.
        assert!(cancel("already-done").is_ok());
        let info = status("already-done").expect("still in map");
        assert_eq!(info.status, TaskStatus::Done);
        clear_tasks();
    }

    #[test]
    fn cancel_on_unknown_id_errors() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        let err = cancel("nope-not-here").unwrap_err();
        assert!(err.contains("no task"));
    }

    /// A background task a person approved in the dialog has no time limit:
    /// it is still running past a command's default limit, keeps printing
    /// past the output cap, and is stopped with what it started when
    /// cancelled.
    #[test]
    fn a_background_task_runs_until_cancelled() {
        let Some(_home) = crate::util::in_throwaway_home(
            module_path!(),
            "a_background_task_runs_until_cancelled",
        ) else {
            return;
        };
        if !crate::agent::shell::sandbox_status().active {
            return;
        }
        let _g = TEST_LOCK.lock();
        let _w = crate::agent::workspace::WS_TEST_LOCK.lock();
        let t = tempfile::tempdir().unwrap();
        let ws = std::fs::canonicalize(t.path()).unwrap();
        crate::agent::workspace::set_root_for_tests(Some(ws.to_string_lossy().into())).unwrap();
        let script = format!(
            "echo $$ > '{w}/task.pid'; sleep 600 & echo $! > '{w}/child.pid'; \
             while :; do head -c 4096 /dev/zero | tr '\\0' x; sleep 0.05; done",
            w = ws.display()
        );
        let info = create(
            script,
            Some(ws.to_string_lossy().into()),
            true,
            Granted::default(),
            false,
        )
        .unwrap();
        let pid_in = |name: &str| -> libc::pid_t {
            std::fs::read_to_string(ws.join(name))
                .ok()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0)
        };
        // SAFETY: signal 0 only asks whether the process exists.
        let alive = |p: libc::pid_t| p > 0 && unsafe { libc::kill(p, 0) } == 0;
        std::thread::sleep(std::time::Duration::from_secs(
            crate::agent::shell::SHELL_TIMEOUT_DEFAULT_SECS + 2,
        ));
        let now = status(&info.id).unwrap();
        assert_eq!(now.status, TaskStatus::Running, "{:?}", now.result);
        let (task, child) = (pid_in("task.pid"), pid_in("child.pid"));
        assert!(alive(task) && alive(child), "{task} {child}");
        cancel(&info.id).unwrap();
        for _ in 0..100 {
            if !alive(task) && !alive(child) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(!alive(task) && !alive(child), "outlived its cancel");
        assert_eq!(status(&info.id).unwrap().status, TaskStatus::Cancelled);
        crate::agent::workspace::set_root_for_tests(None).unwrap();
        clear_tasks();
    }

    /// A task no person approved in the dialog stops at its limit, with what
    /// it started, and says why; one approved there has no limit.
    #[test]
    fn an_unasked_background_task_stops_at_its_limit() {
        assert_eq!(task_limit(true), None);
        assert_eq!(task_limit(false), Some(UNASKED_TASK_LIMIT_SECS));
        let Some(_home) = crate::util::in_throwaway_home(
            module_path!(),
            "an_unasked_background_task_stops_at_its_limit",
        ) else {
            return;
        };
        if !crate::agent::shell::sandbox_status().active {
            return;
        }
        let _g = TEST_LOCK.lock();
        let _w = crate::agent::workspace::WS_TEST_LOCK.lock();
        let t = tempfile::tempdir().unwrap();
        let ws = std::fs::canonicalize(t.path()).unwrap();
        crate::agent::workspace::set_root_for_tests(Some(ws.to_string_lossy().into())).unwrap();
        let script = format!(
            "/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); fork && exit; \
             open(F, \">\", $ARGV[0]); print F $$; close F; sleep 600' '{w}/gc.pid'; \
             sleep 600",
            w = ws.display()
        );
        let info = create_with_limit(
            script,
            Some(ws.to_string_lossy().into()),
            false,
            Granted::default(),
            false,
            Some(2),
        )
        .unwrap();
        let mut now = status(&info.id).unwrap();
        for _ in 0..200 {
            if !matches!(now.status, TaskStatus::Pending | TaskStatus::Running) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
            now = status(&info.id).unwrap();
        }
        let grandchild: libc::pid_t = std::fs::read_to_string(ws.join("gc.pid"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        // SAFETY: signal 0 only asks whether the process exists.
        let alive = |p: libc::pid_t| p > 0 && unsafe { libc::kill(p, 0) } == 0;
        for _ in 0..100 {
            if !alive(grandchild) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        crate::agent::workspace::set_root_for_tests(None).unwrap();
        clear_tasks();
        assert!(grandchild > 0, "{:?}", now.result);
        assert!(!alive(grandchild), "outlived its limit");
        assert_eq!(now.status, TaskStatus::Done, "{:?}", now.error);
        let result = now.result.unwrap();
        assert!(result.timed_out, "{result:?}");
        assert!(
            result
                .stderr
                .contains(crate::agent::shell::BACKGROUND_LIMIT_NOTE),
            "{result:?}"
        );
    }

    #[test]
    fn list_reflects_inserted_tasks() {
        let _g = TEST_LOCK.lock();
        clear_tasks();
        let now = now_unix();
        seed_terminal("a", now, TaskStatus::Done);
        seed_terminal("b", now, TaskStatus::Failed);
        let mut ids: Vec<String> = list().into_iter().map(|i| i.id).collect();
        ids.sort();
        assert_eq!(ids, vec!["a".to_string(), "b".to_string()]);
        clear_tasks();
    }
}
