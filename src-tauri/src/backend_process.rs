//! Backend process lifecycle. Manages BOTH the MLX model server (our child, see
//! `mlx_server`) and the externally-managed Ollama daemon — start/stop,
//! readiness, and stderr ring buffering for whichever backend is selected. Only
//! processes started here are ever stopped.

use crate::mlx_server::{self, GuardEvent, MlxEndpoint, MLX_HOST};
use anyhow::{anyhow, Context, Result};
use parking_lot::Mutex as PLMutex;
use serde::Serialize;
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::process::{ChildStderr, ChildStdout, Command};
use tokio::sync::Mutex;

mod ollama_service;
pub use ollama_service::OllamaServiceStatus;

pub const OLLAMA_HOST: &str = "127.0.0.1";
pub const OLLAMA_PORT: u16 = 11434;

const STDERR_RING_LINES: usize = 64;

/// How long an MLX child that reported ready may take to prove it holds the
/// launch secret before it is stopped as not ours to use.
const PROOF_WAIT: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_secs(3)
} else {
    std::time::Duration::from_secs(30)
};
/// Max consecutive auto-restart attempts before the watcher gives up. A model
/// that crashes immediately on every launch must not loop forever.
pub const MAX_RESTART_ATTEMPTS: u32 = 3;

/// Backoff (seconds) before restart attempt `attempt` (1-indexed). Linear:
/// 2s, 4s, 6s. Pure helper so the capping logic is unit-testable.
pub fn restart_backoff_secs(attempt: u32) -> u64 {
    (attempt as u64) * 2
}

/// Should the watcher attempt another restart given how many have been tried?
/// `attempts_done` is the count of restarts already attempted this crash run.
/// Pure helper — unit-tested in isolation from the process machinery.
pub fn should_attempt_restart(attempts_done: u32) -> bool {
    attempts_done < MAX_RESTART_ATTEMPTS
}

/// Consecutive liveness-probe failures required before the watcher declares a
/// READY backend unresponsive. At the watcher's ~2s tick this is ~6s of no
/// answer, which tolerates a transient GC / weight-page pause without a
/// false-positive restart.
pub const UNRESPONSIVE_THRESHOLD: u32 = 3;

/// Should the watcher declare the backend unresponsive given the consecutive
/// failed-probe count so far? Pure helper so the threshold logic is unit-
/// testable in isolation from any socket. `consecutive` is the number of
/// liveness probes that have failed back-to-back (resets to 0 on any success).
pub fn is_unresponsive(consecutive: u32) -> bool {
    consecutive >= UNRESPONSIVE_THRESHOLD
}

/// Outcome of polling the server: what the watcher should do next.
pub enum WatchOutcome {
    /// Nothing changed, or the server is intentionally stopped.
    Idle,
    /// The running MLX child died unexpectedly — try to restart this model.
    Crashed { model: String, backend: String },
    /// The MLX server reported why it cannot serve this model. Trying again
    /// would fail the same way, so the reason is shown instead.
    StartFailed {
        model: String,
        backend: String,
        reason: String,
    },
    /// A READY backend stopped answering its liveness probe for
    /// `UNRESPONSIVE_THRESHOLD` consecutive ticks (TCP open but HTTP wedged, or
    /// the port itself stopped accepting). `consecutive` is the streak length at
    /// the moment the threshold tripped. MLX is restartable via the existing
    /// backoff machinery; ollama (externally managed) is surfaced as degraded
    /// but never killed.
    Unresponsive {
        model: String,
        backend: String,
        consecutive: u32,
    },
}

#[derive(Default)]
pub struct ServerState {
    inner: Mutex<Option<RunningServer>>,
    app: PLMutex<Option<AppHandle>>,
    stderr_ring: Arc<PLMutex<VecDeque<String>>>,
    /// Which backend the lines currently in `stderr_ring` belong to (e.g.
    /// "mlx"). Set on every start() so `last_error()` / `dead_status()` can
    /// attribute the captured stderr to its source rather than reporting an
    /// orphaned blob. `None` when the ring is empty / no backend has run.
    /// Only the MLX child has piped stderr; ollama is externally managed and
    /// runs detached, so its label is set but the ring stays empty.
    ring_backend: PLMutex<Option<String>>,
    /// True once the backend can answer requests: Ollama accepted a connection,
    /// or our MLX child loaded its model and proved it owns the port. Used so
    /// the UI can distinguish "process running" from "ready to serve requests"
    /// (MLX takes 10-60s to load a model).
    ready: AtomicBool,
    /// Incremented on every start(), stop() and death. Background tasks capture
    /// the value at spawn time and bail if it has changed when they wake up, so
    /// a stale task can't report ready for a server that is gone.
    generation: Arc<AtomicU64>,
    /// Port and secret of the ready MLX server. `ready`, `generation` and this
    /// change together under its lock.
    endpoint: PLMutex<Option<MlxEndpoint>>,
    /// Why the MLX child said it cannot serve its model.
    start_failure: PLMutex<Option<String>>,
    /// Counts start and stop requests, so one that had to download first can
    /// tell that the user has since asked for something else.
    requests: AtomicU64,
    /// Set true by stop(), cleared by start(). Lets the watcher tell an
    /// intentional shutdown apart from an unexpected crash so a user-initiated
    /// stop never triggers auto-restart.
    intentional_stop: Arc<AtomicBool>,
    /// Consecutive failed liveness probes for the CURRENT ready backend (item
    /// 5). Reset to 0 on every successful probe, on start(), and on stop(). The
    /// watcher reads this via `poll()` and trips `WatchOutcome::Unresponsive`
    /// once it reaches `UNRESPONSIVE_THRESHOLD`. Only ever incremented while the
    /// backend is ready=true (a not-yet-ready backend is "still warming up", not
    /// unresponsive).
    unresponsive_streak: Arc<AtomicU32>,
    /// Last `server-status` payload actually emitted. The 2s watcher tick
    /// used to re-emit an unchanged status forever — every tick crossed the
    /// IPC bridge and re-rendered the React shell at idle (perf review
    /// M12/M30, 2026-06-09). Real transitions always differ field-wise
    /// (ready flip, model change, last_error update), so suppressing
    /// identical payloads loses nothing.
    last_emitted: PLMutex<Option<ServerStatus>>,
    /// Model id most recently started (item 3). `dead_status()` clears the live
    /// model, so by the time the watcher reaches `emit_gave_up` the running
    /// model is gone — we keep the last-started id here so the recovery payload
    /// can name the model that failed (and the UI can suggest a smaller one).
    last_crashed_model: PLMutex<Option<String>>,
}

struct RunningServer {
    child: Option<crate::mlx_server::ServerChild>, // None for ollama (already running)
    model: String,
    backend: String,
}

impl RunningServer {
    /// `None` while alive, else the exit code (if it exited normally).
    fn exited(&mut self) -> Option<Option<i32>> {
        match self.child.as_mut()?.try_wait() {
            Ok(None) => None,
            Ok(Some(status)) => Some(status.code()),
            Err(_) => Some(None),
        }
    }
}

/// Structured terminal-failure payload (item 3) emitted as `backend-gave-up`
/// once auto-restart is exhausted. The frontend turns this into an actionable
/// recovery panel: the captured stderr tail, a Retry button, and a
/// hardware-aware "try a smaller model" suggestion.
#[derive(Serialize, Clone)]
pub struct BackendGaveUp {
    pub model: String,
    pub backend: String,
    pub attempts: u32,
    /// Raw (unfiltered) tail of the model server's stderr ring — the real
    /// traceback / OOM / "model not found" lines, for display.
    pub stderr_tail: String,
}

#[derive(Serialize, Clone, PartialEq)]
pub struct ServerStatus {
    pub running: bool,
    /// True when the backend can answer requests. For Ollama this is set during
    /// start(); for MLX this flips after the model finishes loading.
    pub ready: bool,
    pub model: Option<String>,
    pub backend: Option<String>,
    pub host: String,
    /// 0 for MLX until it is ready: the port is chosen per launch.
    pub port: u16,
    pub last_error: Option<String>,
}

impl ServerState {
    pub fn set_app(&self, app: AppHandle) {
        *self.app.lock() = Some(app);
    }

    /// Forget the current server's readiness and address, and make its
    /// background tasks stale. Returns the new generation.
    fn invalidate(&self) -> u64 {
        let mut endpoint = self.endpoint.lock();
        *endpoint = None;
        crate::agent::shell::set_model_server_port("mlx", None);
        self.ready.store(false, Ordering::Release);
        self.unresponsive_streak.store(0, Ordering::Release);
        self.generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Publish a verified MLX server. False if it was stopped or replaced.
    fn publish(&self, generation: u64, server: MlxEndpoint) -> bool {
        let mut endpoint = self.endpoint.lock();
        if self.generation.load(Ordering::Acquire) != generation {
            return false;
        }
        crate::agent::shell::set_model_server_port("mlx", Some(server.port));
        *endpoint = Some(server);
        self.ready.store(true, Ordering::Release);
        true
    }

    /// Register a start request; see [`Self::is_latest_request`].
    pub fn begin_request(&self) -> u64 {
        self.requests.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn latest_request(&self) -> u64 {
        self.requests.load(Ordering::Acquire)
    }

    /// False once another start or stop was requested after `request`.
    pub fn is_latest_request(&self, request: u64) -> bool {
        self.latest_request() == request
    }

    fn emit(&self, status: &ServerStatus) {
        if let Some(app) = self.app.lock().clone() {
            {
                let mut last = self.last_emitted.lock();
                if last.as_ref() == Some(status) {
                    return; // unchanged — skip the IPC + frontend re-render
                }
                *last = Some(status.clone());
            }
            let _ = app.emit("server-status", status);
        }
    }

    fn last_error(&self) -> Option<String> {
        // Filter to lines that actually look like errors. MLX prints normal
        // startup info (loading model, server URL, etc.) to stderr; without
        // filtering, those would be reported as "last_error" on the UI.
        let ring = self.stderr_ring.lock();
        let errors: Vec<&String> = ring
            .iter()
            .filter(|l| {
                let lc = l.to_ascii_lowercase();
                lc.contains("error")
                    || lc.contains("traceback")
                    || lc.contains("exception")
                    || lc.contains("failed")
                    || l.starts_with("  File \"") // python stack frames
            })
            .collect();
        if errors.is_empty() {
            None
        } else {
            // Attribute the captured stderr to the backend it came from so a UI
            // surfacing this last_error knows which process logged it (only the
            // MLX child pipes stderr today; the label future-proofs the readers).
            let label = self
                .ring_backend
                .lock()
                .clone()
                .unwrap_or_else(|| "backend".to_string());
            let joined = errors
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            Some(format!("[{label}] {joined}"))
        }
    }

    fn clear_stderr(&self) {
        self.stderr_ring.lock().clear();
        *self.ring_backend.lock() = None;
    }

    pub async fn start(self: &Arc<Self>, model: String, backend: String) -> Result<ServerStatus> {
        let mut guard = self.inner.lock().await;
        if let Some(existing) = guard.as_mut() {
            if existing.model == model && existing.backend == backend && existing.exited().is_none()
            {
                return Ok(self.live_status(&existing.model, &existing.backend));
            }
        }
        // Check the model before giving up the one that is running.
        let launch = if backend == "mlx" {
            let options = mlx_server::LaunchOptions::from_settings();
            Some(mlx_server::prepare(&model, &options).await?)
        } else {
            None
        };
        if let Some(mut existing) = guard.take() {
            if let Some(child) = existing.child.as_mut() {
                kill_child(child).await;
            }
        }
        self.clear_stderr();
        *self.start_failure.lock() = None;
        // Label the (about-to-be-populated) stderr ring with the backend being
        // started so last_error()/dead_status() can attribute it.
        *self.ring_backend.lock() = Some(backend.clone());
        // Remember the model being started so the terminal `backend-gave-up`
        // recovery payload (item 3) can name it after dead_status() has cleared
        // the live model field.
        *self.last_crashed_model.lock() = Some(model.clone());
        // A fresh start clears any pending intentional-stop flag — the watcher
        // should treat a future death of this new server as a crash.
        self.intentional_stop.store(false, Ordering::Release);
        let my_generation = self.invalidate();

        let Some(launch) = launch else {
            // An Ollama service Froglips started under another proxy setting
            // is restarted with this one before it is used.
            ollama_on_current_proxy().await.map_err(|e| anyhow!(e))?;
            // Probe the daemon so we don't claim ready while ollama is down.
            // First chat call would hang otherwise. TCP connect is cheap and
            // doesn't need an HTTP client dep.
            //
            // Audit MED (2026-05-28): retry with backoff instead of a single
            // connect. A daemon that's restarting (brew-services bounce,
            // systemd delay, or a just-launched `ollama serve`) can refuse
            // one connect then accept the next 200ms later; failing the
            // whole model load on a single transient ECONNREFUSED forced an
            // unnecessary user retry. Five attempts with a 200ms gap ≈ 1s
            // worst case before giving up — still well under the old single
            // 2s timeout in the common already-up case (first attempt wins).
            let addr = format!("{}:{}", OLLAMA_HOST, OLLAMA_PORT);
            let mut last_err: Option<String> = None;
            let mut connected = false;
            for attempt in 0..5 {
                if attempt > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                let probe = tokio::net::TcpStream::connect(&addr);
                match tokio::time::timeout(std::time::Duration::from_secs(2), probe).await {
                    Ok(Ok(_)) => {
                        connected = true;
                        break;
                    }
                    Ok(Err(e)) => last_err = Some(e.to_string()),
                    Err(_) => last_err = Some("connect timed out".to_string()),
                }
            }
            if !connected {
                // Inference perf O5 (2026-06-11): the port is CLOSED, so no
                // user-managed daemon exists to fight with — start our own
                // `ollama serve` (DETACHED, not tracked — see
                // spawn_ollama_daemon) so the env-only tuning knobs (flash
                // attention, KV q8_0, keep_alive) apply without user setup.
                // An externally-started daemon (port open) never reaches here.
                match spawn_ollama_daemon().await {
                    Ok(()) => {
                        // Wait for the daemon to bind (cold start is slow).
                        for _ in 0..30 {
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                            if tokio::time::timeout(
                                std::time::Duration::from_secs(1),
                                tokio::net::TcpStream::connect(&addr),
                            )
                            .await
                            .map(|r| r.is_ok())
                            .unwrap_or(false)
                            {
                                connected = true;
                                break;
                            }
                        }
                    }
                    // Waiting for the user's proxy choice: say so, not "unreachable".
                    Err(e) if crate::net::outbound_hold().is_some() => return Err(e),
                    Err(e) => {
                        crate::diagnostics::warn_with(
                            "backend",
                            "ollama daemon spawn fallback failed",
                            serde_json::json!({ "error": e.to_string() }),
                        );
                        crate::health::set(
                            "backend",
                            crate::health::HealthState::Degraded,
                            &format!("ollama daemon spawn fallback failed: {e}"),
                        );
                    }
                }
            }
            if !connected {
                return Err(anyhow!(
                    "ollama daemon not reachable at {addr} after 5 attempts: {} — ensure `ollama serve` is running",
                    last_err.unwrap_or_else(|| "unknown".into()),
                ));
            }
            // Whatever accepted the connection is used only once it is shown
            // to be Ollama, outside the agent sandbox.
            verify_ollama_listener().await.map_err(|e| anyhow!(e))?;
            // Ollama is externally managed — never tracked as our child
            // (the spawned daemon, if any, runs detached).
            *guard = Some(RunningServer {
                child: None,
                model: model.clone(),
                backend: backend.clone(),
            });
            self.ready.store(true, Ordering::Release);
            // Recovery: the backend is reachable again — clear any degraded
            // health recorded by an earlier spawn-fallback failure.
            crate::health::clear("backend");
            return Ok(self.live_status(&model, &backend));
        };

        *guard = Some(self.spawn_mlx(launch, my_generation).await?);
        drop(guard);

        let status = self.live_status(&model, &backend);
        self.emit(&status);
        Ok(status)
    }

    /// Start the MLX child and the tasks that follow its output. Its death is
    /// noticed by poll(), which the watcher in lib.rs::setup calls periodically.
    async fn spawn_mlx(
        self: &Arc<Self>,
        launch: mlx_server::Launch,
        my_generation: u64,
    ) -> Result<RunningServer> {
        let (mut child, token) = launch.spawn().await?;
        if let Some(stderr) = child.stderr.take() {
            self.keep_stderr(stderr, my_generation);
        }
        if let Some(stdout) = child.stdout.take() {
            self.await_ready(stdout, token, my_generation, launch.model.clone());
        }
        Ok(RunningServer {
            child: Some(child),
            model: launch.model,
            backend: "mlx".into(),
        })
    }

    /// Pump the child's stderr into the bounded ring.
    fn keep_stderr(&self, stderr: ChildStderr, my_generation: u64) {
        let ring = self.stderr_ring.clone();
        let generation = self.generation.clone();
        tokio::spawn(mlx_server::for_each_line(stderr, move |line| {
            // Also stop on app shutdown: a hard exit sets the global flag
            // without necessarily calling stop() on this backend.
            if crate::is_shutting_down() || generation.load(Ordering::Acquire) != my_generation {
                return false;
            }
            let mut r = ring.lock();
            if r.len() >= STDERR_RING_LINES {
                r.pop_front();
            }
            r.push_back(line);
            true
        }));
    }

    /// Wait in the background for the child to report its port or a failure.
    /// The server counts as ready only after it proved that it holds this
    /// launch's secret.
    fn await_ready(
        self: &Arc<Self>,
        stdout: ChildStdout,
        token: String,
        my_generation: u64,
        model: String,
    ) {
        let (tx, mut events) = tokio::sync::mpsc::channel::<GuardEvent>(1);
        tokio::spawn(mlx_server::for_each_line(stdout, move |line| {
            if let Ok(event) = serde_json::from_str(&line) {
                let _ = tx.try_send(event);
            }
            true
        }));
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let stale = || {
                crate::is_shutting_down()
                    || state.generation.load(Ordering::Acquire) != my_generation
            };
            // Large models can take minutes to map; say so now and then instead
            // of leaving "loading" unexplained.
            let mut waited = 0u64;
            let event = loop {
                tokio::select! {
                    event = events.recv() => break event,
                    _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                }
                if stale() {
                    return;
                }
                waited += 1;
                if matches!(waited, 10 | 30 | 60) || waited.is_multiple_of(300) {
                    crate::diagnostics::info(
                        "backend-process",
                        &format!("MLX is still loading \"{model}\" after {waited}s"),
                    );
                }
            };
            let port = match event {
                Some(GuardEvent::Ready { port }) => port,
                Some(GuardEvent::Failed { reason }) => {
                    if !stale() {
                        *state.start_failure.lock() = Some(reason);
                    }
                    return;
                }
                None => return, // died; poll() reports it
            };
            let server = MlxEndpoint::new(port, token);
            let proof_deadline = std::time::Instant::now() + PROOF_WAIT;
            while !server.is_ours().await {
                if stale() {
                    return;
                }
                if std::time::Instant::now() >= proof_deadline {
                    state.refuse_unproven(my_generation, &model, port).await;
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
            if state.publish(my_generation, server) {
                crate::health::clear("backend");
                state.emit(&state.live_status(&model, "mlx"));
            }
        });
    }

    /// The child reported ready but never proved it holds the launch secret:
    /// stop it and keep the reason, so nobody waits on it forever.
    async fn refuse_unproven(&self, generation: u64, model: &str, port: u16) {
        let mut guard = self.inner.lock().await;
        if self.generation.load(Ordering::Acquire) != generation {
            return;
        }
        *self.start_failure.lock() = Some(format!(
            "The MLX server for \"{model}\" did not prove that Froglips started it (port {port}), \
             so it was stopped. Update Froglips, or install the tested version with: \
             pip install mlx-lm==0.31.3"
        ));
        if let Some(child) = guard.as_mut().and_then(|s| s.child.as_mut()) {
            kill_child(child).await;
        }
    }

    /// Address and secret of the MLX server running `model`, waiting while it
    /// loads. `Ok(None)` means a different model or backend is running.
    pub async fn mlx_endpoint(&self, model: &str) -> Result<Option<MlxEndpoint>> {
        loop {
            {
                let mut guard = self.inner.lock().await;
                let Some(server) = guard.as_mut() else {
                    return Err(anyhow!(
                        "No model is running. Press Start to load \"{model}\""
                    ));
                };
                if server.backend != "mlx" || server.model != model {
                    return Ok(None);
                }
                let why = self.start_failure.lock().clone();
                if let Some(why) = why {
                    return Err(anyhow!(why));
                }
                if server.exited().is_some() {
                    return Err(anyhow!("The MLX server for \"{model}\" stopped"));
                }
                if let Some(endpoint) = self.endpoint.lock().clone() {
                    return Ok(Some(endpoint));
                }
            }
            if crate::is_shutting_down() {
                return Err(anyhow!("Froglips is closing"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
    }

    pub async fn stop(&self) {
        // Mark intentional BEFORE killing so a watcher poll racing this stop
        // sees the flag and never misclassifies the kill as a crash.
        self.intentional_stop.store(true, Ordering::Release);
        self.begin_request();
        let mut guard = self.inner.lock().await;
        if let Some(mut s) = guard.take() {
            if let Some(child) = s.child.as_mut() {
                kill_child(child).await;
            }
        }
        drop(guard);
        self.invalidate();
        let s = self.dead_status();
        self.emit(&s);
    }

    /// Poll the running server for the watcher loop. Unlike `status()`, this
    /// reports whether a death was an unexpected crash (eligible for
    /// auto-restart) versus an intentional stop, and returns the dead server's
    /// model/backend so the watcher can relaunch it.
    pub async fn poll(&self) -> WatchOutcome {
        let mut guard = self.inner.lock().await;
        let dead = guard
            .as_mut()
            .and_then(|s| Some((s.exited()?, s.model.clone(), s.backend.clone())));
        match dead {
            None => {
                // Mirror status()'s emit for the no-death path.
                let alive = guard.as_ref().map(|s| (s.model.clone(), s.backend.clone()));
                let s = match guard.as_ref() {
                    Some(s) => self.live_status(&s.model, &s.backend),
                    None => self.dead_status(),
                };
                drop(guard);
                self.emit(&s);

                // Liveness probe (item 5). Only meaningful for a backend that is
                // alive AND has reported ready — a not-yet-ready backend is
                // "still warming up", not unresponsive. Gated behind the
                // `backend_liveness_probe` setting (default on). The probe runs
                // OUTSIDE the inner lock (already dropped) so a slow HTTP GET
                // never blocks start()/stop().
                if let Some((model, backend)) = alive {
                    if self.ready.load(Ordering::Acquire) && liveness_probe_enabled() {
                        // A wedged backend makes probe_responsive() block up to
                        // ~4s (2s TCP + 2s HTTP). Race it against the shutdown
                        // signal so app exit isn't delayed by a stuck probe
                        // (perf review 2026-06-14); the inter-tick sleep in the
                        // watcher is already shutdown-raced, but this in-poll
                        // await was not. The sticky-flag check covers the window
                        // where shutdown was requested before we parked on
                        // notified() (notify_waiters only wakes parked waiters).
                        if crate::is_shutting_down() {
                            return WatchOutcome::Idle;
                        }
                        let my_generation = self.generation.load(Ordering::Acquire);
                        let shutdown = crate::shutdown_signal();
                        let responsive = tokio::select! {
                            _ = shutdown.notified() => return WatchOutcome::Idle,
                            r = self.probe_responsive(&backend) => r,
                        };
                        // Discard the result if the backend was replaced/stopped
                        // while the probe was in flight — the streak belongs to
                        // whatever is running now, not the old generation.
                        if self.generation.load(Ordering::Acquire) != my_generation {
                            return WatchOutcome::Idle;
                        }
                        if responsive {
                            // Recovery: clear streak + any degraded health.
                            if self.unresponsive_streak.swap(0, Ordering::AcqRel) > 0 {
                                crate::health::clear("backend");
                            }
                        } else {
                            let consecutive =
                                self.unresponsive_streak.fetch_add(1, Ordering::AcqRel) + 1;
                            if is_unresponsive(consecutive) {
                                return WatchOutcome::Unresponsive {
                                    model,
                                    backend,
                                    consecutive,
                                };
                            }
                        }
                    }
                }
                WatchOutcome::Idle
            }
            Some((code, model, backend)) => {
                let exit_refused = code == Some(mlx_server::EXIT_REFUSED);
                if exit_refused && self.start_failure.lock().is_none() {
                    // The reason was written just before the exit; let the
                    // reader catch up.
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                // A child stopped for a recorded reason is not retried either.
                let refused = exit_refused || self.start_failure.lock().is_some();
                *guard = None;
                drop(guard);
                self.invalidate();
                if self.intentional_stop.load(Ordering::Acquire) {
                    let s = self.dead_status();
                    self.emit(&s);
                    WatchOutcome::Idle
                } else if refused {
                    let reason = self.start_failure.lock().clone();
                    WatchOutcome::StartFailed {
                        reason: reason
                            .unwrap_or_else(|| format!("\"{model}\" could not be loaded")),
                        model,
                        backend,
                    }
                } else {
                    WatchOutcome::Crashed { model, backend }
                }
            }
        }
    }

    /// Lightweight liveness probe for the CURRENTLY-running backend (item 5).
    ///
    /// The MLX server has to answer an identity challenge, so a foreign listener
    /// never counts as healthy; for Ollama, the program holding its port must
    /// pass [`verify_ollama_listener`]. Then stage 1 TCP-connects to its port
    /// and stage 2 issues a cheap HTTP GET to `/api/version`: TCP-open but
    /// HTTP-timeout means WEDGED (the daemon accepts connections but its request
    /// loop is stuck). Any non-2xx-or-timeout (incl. 5xx) counts as a failure for
    /// streak purposes: a backend returning 500 to its own health endpoint is
    /// not serving.
    ///
    /// The MLX guard answers each request on its own thread, so a long
    /// generation does not fail this probe.
    pub async fn probe_responsive(&self, backend: &str) -> bool {
        const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
        if backend != "ollama" {
            let endpoint = self.endpoint.lock().clone();
            return match endpoint {
                Some(server) => server.is_ours().await,
                None => false,
            };
        }
        // A listener that is not Ollama never counts as healthy.
        if verify_ollama_listener().await.is_err() {
            return false;
        }
        // Stage 1: TCP connect.
        let addr = format!("{OLLAMA_HOST}:{OLLAMA_PORT}");
        let tcp_ok = matches!(
            tokio::time::timeout(PROBE_TIMEOUT, tokio::net::TcpStream::connect(&addr)).await,
            Ok(Ok(_))
        );
        if !tcp_ok {
            return false;
        }
        // Stage 2: HTTP GET on the shared loopback client (per-probe timeout).
        let url = format!("http://{addr}/api/version");
        match mlx_server::loopback_client()
            .get(&url)
            .timeout(PROBE_TIMEOUT)
            .send()
            .await
        {
            Ok(resp) => resp.status().is_success(),
            Err(_) => false, // timeout / connection reset mid-request => wedged
        }
    }

    /// Emit a transient "unresponsive" status so the UI can surface a wedged
    /// backend. Used by the watcher's `Unresponsive` arm.
    ///
    /// Correctness (review 2026-06-14): an unresponsive backend is NOT dead —
    /// `poll()` only reaches the `Unresponsive` branch while the process is
    /// alive and the port is still open (the probe is "TCP open but HTTP
    /// wedged"). Building from `dead_status()` reported `running:false`,
    /// `host:""`, `port:0`, which is factually wrong and, for the ollama path
    /// (the watcher `continue`s with no follow-up emit), is the TERMINAL status
    /// the UI sees — a running daemon shown as process-dead with no connection
    /// info. Build from `live_status()` (keeps running:true + correct host/port)
    /// and override `ready=false` + set `last_error` so the UI shows
    /// "running but degraded" instead.
    pub fn emit_unresponsive(&self, model: &str, backend: &str) {
        // `live_status` reports the failed probes itself, so every sender
        // agrees and the payload stays the same from tick to tick.
        self.emit(&self.live_status(model, backend));
    }

    /// Whether the watcher may give a fresh restart budget: the server is not
    /// still loading and no liveness probe is currently failing.
    pub async fn crash_budget_renews(&self) -> bool {
        let status = self.status().await;
        (status.ready || !status.running) && self.unresponsive_streak.load(Ordering::Acquire) == 0
    }

    /// Emit a transient "restarting" status so the UI can show progress while
    /// the watcher backs off and relaunches a crashed model server.
    pub fn emit_restarting(&self, model: &str, backend: &str, attempt: u32) {
        let mut s = self.dead_status();
        s.model = Some(model.into());
        s.backend = Some(backend.into());
        s.last_error = Some(format!(
            "model server crashed — restarting (attempt {attempt}/{MAX_RESTART_ATTEMPTS})"
        ));
        self.emit(&s);
    }

    /// Emit a terminal "gave up" status after exhausting restart attempts.
    ///
    /// In addition to the existing `server-status` (so older UI keeps working)
    /// this emits a structured `backend-gave-up` event carrying the crashed
    /// model, the attempt count, and the captured stderr tail so the picker can
    /// offer actionable recovery (smaller-model suggestion, retry, log view)
    /// instead of a dead-end (item 3).
    pub fn emit_gave_up(&self, attempts: u32) {
        let mut s = self.dead_status();
        let detail = s
            .last_error
            .take()
            .map(|e| format!(" — check the model / logs:\n{e}"))
            .unwrap_or_else(|| " — check the model / logs".into());
        s.last_error = Some(format!(
            "model server crashed {attempts} times, giving up{detail}"
        ));
        // Capture model/backend BEFORE emitting the dead status (the ring's
        // attribution + the recovery payload share the same source).
        let model = self.last_crashed_model.lock().clone().unwrap_or_default();
        let backend = self
            .ring_backend
            .lock()
            .clone()
            .unwrap_or_else(|| "mlx".to_string());
        let stderr_tail = self.stderr_tail();
        self.emit(&s);
        if let Some(app) = self.app.lock().clone() {
            let _ = app.emit(
                "backend-gave-up",
                BackendGaveUp {
                    model,
                    backend,
                    attempts,
                    stderr_tail,
                },
            );
        }
    }

    /// Emit why a model could not be started, with the same recovery panel as
    /// [`Self::emit_gave_up`] (0 attempts: it was not retried).
    pub fn emit_start_failed(&self, model: &str, backend: &str, reason: &str) {
        let mut s = self.dead_status();
        s.last_error = Some(reason.to_string());
        self.emit(&s);
        if let Some(app) = self.app.lock().clone() {
            let _ = app.emit(
                "backend-gave-up",
                BackendGaveUp {
                    model: model.into(),
                    backend: backend.into(),
                    attempts: 0,
                    stderr_tail: reason.into(),
                },
            );
        }
    }

    /// Join the captured stderr ring into a single string for the recovery
    /// payload. Unfiltered (unlike `last_error`) so the user sees the real
    /// tail — the actual Python traceback / OOM line, not just lines matching
    /// the error keyword filter.
    fn stderr_tail(&self) -> String {
        let ring = self.stderr_ring.lock();
        ring.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    pub async fn status(&self) -> ServerStatus {
        let mut guard = self.inner.lock().await;
        // A dead child stays in place for poll(), which decides what to do next.
        if guard.as_mut().is_some_and(|s| s.exited().is_some()) {
            return self.dead_status();
        }
        match guard.as_ref() {
            Some(s) => self.live_status(&s.model, &s.backend),
            None => self.dead_status(),
        }
    }

    fn live_status(&self, model: &str, backend: &str) -> ServerStatus {
        let (host, port) = if backend == "ollama" {
            (OLLAMA_HOST, OLLAMA_PORT)
        } else {
            let port = self.endpoint.lock().as_ref().map_or(0, |e| e.port);
            (MLX_HOST, port)
        };
        // `ready` stays set for a wedged server so it keeps being probed; what
        // is reported is that it can't answer.
        let wedged = is_unresponsive(self.unresponsive_streak.load(Ordering::Acquire));
        ServerStatus {
            running: true,
            ready: self.ready.load(Ordering::Acquire) && !wedged,
            model: Some(model.into()),
            backend: Some(backend.into()),
            host: host.into(),
            port,
            last_error: wedged.then(|| {
                format!(
                    "{backend} backend stopped responding ({UNRESPONSIVE_THRESHOLD} or more \
                     consecutive failed liveness probes) — the port is open but the server is \
                     not answering"
                )
            }),
        }
    }

    fn dead_status(&self) -> ServerStatus {
        ServerStatus {
            running: false,
            ready: false,
            model: None,
            backend: None,
            host: String::new(),
            port: 0,
            last_error: self.last_error(),
        }
    }
}

async fn kill_child(child: &mut crate::mlx_server::ServerChild) {
    // `tokio::process::Child::kill()` already sends SIGKILL on Unix — no
    // SIGTERM-first courtesy step. If the wait times out the process is in
    // uninterruptible kernel state (Metal driver hang, FUSE blocked, etc.)
    // and we can't reap it cleanly. Log the PID so the user can find it.
    let pid_for_log = child.id();
    let _ = child.kill().await;
    // Nor does anything it started go on.
    child.stop_leftovers();
    let reaped = tokio::time::timeout(std::time::Duration::from_secs(3), child.wait()).await;
    if reaped.is_err() {
        if let Some(pid) = pid_for_log {
            crate::diagnostics::warn_with(
                "backend",
                &format!(
                    "child pid {pid} did not exit within 3s of SIGKILL — \
                     possible kernel-state hang"
                ),
                serde_json::json!({ "pid": pid }),
            );
        }
    }
}

/// Start `ollama serve` with the tuned env that an externally-managed daemon
/// can't receive from us:
///   OLLAMA_FLASH_ATTENTION=1   — +5-20% tok/s on long context (Metal)
///   OLLAMA_KV_CACHE_TYPE=q8_0  — KV cache RAM −~50%, negligible quality loss
///   OLLAMA_KEEP_ALIVE          — settings-driven idle retention
///   OLLAMA_NUM_PARALLEL=1      — single-user app; parallel slots multiply KV
/// Does nothing when the port is already open (no daemon to fight). PATH
/// already extended by ensure_path_for_gui for Finder/Dock launches.
///
/// It runs DETACHED, exactly as if the user ran it themselves, and is not
/// killed with the app: kill_on_drop would SIGKILL `ollama serve`, orphaning
/// the `llama-server` runner it forks (leaked GPU/RAM + held port), and a slow
/// cold start must not be torn down mid-load. Its process and the proxy it got
/// are recorded beside settings.json, so when the proxy setting changes, or a
/// later launch uses another one, it is asked to quit (SIGTERM, which lets it
/// stop its runners) and started again with the new setting.
async fn spawn_ollama_daemon() -> Result<()> {
    match ollama_service::Service::real() {
        // Recorded, so a later proxy setting or launch can restart it.
        Some(service) => ollama_service::start_if_closed(&service).await,
        None => {
            let _child = ollama_daemon_command(crate::settings::load_plain().ollama_keep_alive)?
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(false)
                .spawn()
                .context("spawn `ollama serve` (is ollama installed?)")?;
            Ok(())
        }
    }
}

/// The `ollama serve` command [`spawn_ollama_daemon`] runs.
fn ollama_daemon_command(keep_alive: Option<String>) -> Result<Command> {
    let program = ollama_program()?;
    ollama_daemon_command_with(program.as_os_str(), keep_alive)
}

/// The `ollama` program the app runs, by absolute path (see `programs.rs`).
pub(crate) fn ollama_program() -> Result<std::path::PathBuf> {
    crate::programs::find("ollama").ok_or_else(|| {
        anyhow!(crate::programs::not_found_message(
            "ollama",
            None,
            "Install it with Homebrew (brew install ollama) or from ollama.com.",
        ))
    })
}

/// [`ollama_daemon_command`] with another program, for tests.
fn ollama_daemon_command_with(
    program: &std::ffi::OsStr,
    keep_alive: Option<String>,
) -> Result<Command> {
    // The daemon outlives the app and keeps the proxy it starts with, so it
    // must not start with the stand-in used while the proxy choice is unknown.
    crate::net::check_not_held().map_err(|reason| {
        anyhow!("{reason}. Froglips starts the Ollama service once you have saved it")
    })?;
    let keep = keep_alive.unwrap_or_else(|| "30m".to_string());
    // kill_on_drop(false): dropping the handle leaves the OS process running.
    let mut cmd = Command::new(program);
    cmd.arg("serve")
        .env("OLLAMA_FLASH_ATTENTION", "1")
        .env("OLLAMA_KV_CACHE_TYPE", "q8_0")
        .env("OLLAMA_KEEP_ALIVE", keep)
        .env("OLLAMA_NUM_PARALLEL", "1");
    // Route the daemon's OUTBOUND egress (e.g. `:cloud` model calls to
    // ollama.com) through the anonymizing proxy. NO_PROXY keeps the local
    // serving socket (127.0.0.1:11434) direct. No-op when no proxy is set.
    cmd.envs(crate::net::proxy_env());
    Ok(cmd)
}

/// Before the Ollama service is used: when it is one Froglips started with
/// another proxy setting than the one in effect, stop it and start it again
/// with this one. Errors when it cannot be brought onto the current setting,
/// so nothing is sent through it on the old one. A service Froglips did not
/// start is left alone.
pub async fn ollama_on_current_proxy() -> Result<(), String> {
    let Some(service) = ollama_service::Service::real() else {
        return Ok(());
    };
    match ollama_service::restart_if_off_proxy(&service).await {
        Ok(ollama_service::Restart::Stopped(reason)) => Err(format!(
            "the Ollama service was stopped because it had another proxy setting, and could \
             not start again: {reason}"
        )),
        Ok(_) => Ok(()),
        Err(e) => Err(format!("{e:#}")),
    }
}

/// Make sure an Ollama service listens, starting Froglips' own (recorded,
/// with the proxy in effect) when none does, that a service Froglips
/// started has the proxy in effect, and that the listener passes
/// [`verify_ollama_listener`]. For `ollama` commands that talk to the
/// service, such as `ollama pull`.
pub async fn ensure_ollama_service() -> Result<(), String> {
    ollama_on_current_proxy().await?;
    spawn_ollama_daemon().await.map_err(|e| format!("{e:#}"))?;
    for _ in 0..50 {
        if ollama_port_open(OLLAMA_PORT).await {
            return verify_ollama_listener().await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    Err(format!(
        "the Ollama service did not start at {OLLAMA_HOST}:{OLLAMA_PORT}"
    ))
}

/// Ok when every program listening on Ollama's port is `ollama`, run from a
/// place the agent sandbox cannot change and not from inside that sandbox;
/// otherwise why nothing may be sent there. Checked before any request that
/// carries a person's text.
pub async fn verify_ollama_listener() -> Result<(), String> {
    crate::listener::check_async(OLLAMA_PORT, OLLAMA_LISTENER)
        .await
        .map_err(|r| ollama_listener_refusal(&r))
}

/// Why nothing was sent to Ollama, for the window.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaRefusal {
    /// Nothing listens on Ollama's port (it may be starting again).
    pub not_listening: bool,
    pub message: String,
}

/// [`verify_ollama_listener`], saying apart a port nothing listens on.
pub async fn ollama_listener_verdict() -> Result<(), OllamaRefusal> {
    crate::listener::check_async(OLLAMA_PORT, OLLAMA_LISTENER)
        .await
        .map_err(|r| for_window(&r))
}

fn for_window(r: &crate::listener::Refusal) -> OllamaRefusal {
    OllamaRefusal {
        not_listening: *r == crate::listener::Refusal::NotListening,
        message: ollama_listener_refusal(r),
    }
}

/// [`verify_ollama_listener`] for blocking callers.
pub fn verify_ollama_listener_blocking() -> Result<(), String> {
    crate::listener::check(OLLAMA_PORT, OLLAMA_LISTENER).map_err(|r| ollama_listener_refusal(&r))
}

const OLLAMA_LISTENER: crate::listener::Want = crate::listener::Want::Program("ollama");

fn ollama_listener_refusal(r: &crate::listener::Refusal) -> String {
    format!(
        "Not sent to Ollama: {}",
        r.message("Ollama", &format!("{OLLAMA_HOST}:{OLLAMA_PORT}"))
    )
}

/// Whether something accepts connections on `port` of this Mac.
async fn ollama_port_open(port: u16) -> bool {
    let addr = format!("{OLLAMA_HOST}:{port}");
    let probe = tokio::net::TcpStream::connect(&addr);
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(1), probe).await,
        Ok(Ok(_))
    )
}

/// Whether the running Ollama service is one Froglips started with the proxy
/// setting in effect.
pub async fn ollama_service_status() -> OllamaServiceStatus {
    let s = match ollama_service::Service::real() {
        Some(service) => ollama_service::status(&service).await,
        None => OllamaServiceStatus {
            listening: ollama_port_open(OLLAMA_PORT).await,
            ..OllamaServiceStatus::default()
        },
    };
    let proxy = crate::net::proxy_url();
    let held = crate::net::outbound_hold();
    ollama_service::with_cloud_route(s, proxy.as_deref(), held.as_deref())
}

/// Why a chat with an Ollama Cloud model would not go through the proxy now
/// (see [`OllamaServiceStatus::cloud_bypass`]); `None` when it would.
pub async fn ollama_cloud_bypass() -> Option<String> {
    ollama_service_status().await.cloud_bypass
}

/// An Ollama model name that runs on ollama.com rather than this Mac.
pub fn is_ollama_cloud_tag(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    m.contains(":cloud") || m.ends_with("-cloud")
}

/// Whether `model` runs on ollama.com (see [`crate::models::ollama_model_remote`]);
/// None when that cannot be learned.
pub async fn ollama_model_is_remote(model: &str) -> Result<Option<bool>> {
    if is_ollama_cloud_tag(model) {
        return Ok(Some(true));
    }
    let name = model.to_string();
    tokio::task::spawn_blocking(move || crate::models::ollama_model_remote(&name))
        .await
        .context("check where the Ollama model runs")
}

/// Refuse an Ollama chat that would reach ollama.com without the proxy: the
/// model runs on Ollama Cloud, or cannot be confirmed to run on this Mac, and
/// [`ollama_cloud_bypass`] names a reason. For chats nobody can be asked about.
pub async fn check_ollama_cloud_route(model: &str) -> Result<()> {
    let Some(reason) = ollama_cloud_bypass().await else {
        return Ok(());
    };
    let remote = ollama_model_is_remote(model).await.with_context(|| {
        format!("Not sent: could not check whether \"{model}\" runs on Ollama Cloud")
    })?;
    match cloud_route_refusal(model, remote, &reason) {
        Some(msg) => Err(anyhow!(msg)),
        None => Ok(()),
    }
}

/// Why a chat with `model` is not sent while the route bypasses the proxy for
/// `reason`; None only for a model known to run on this Mac.
fn cloud_route_refusal(model: &str, remote: Option<bool>, reason: &str) -> Option<String> {
    match remote {
        Some(false) => None,
        Some(true) => Some(format!(
            "Not sent: \"{model}\" runs on Ollama Cloud, and {reason}"
        )),
        None => Some(format!(
            "Not sent: \"{model}\" may run on Ollama Cloud (Froglips could not confirm it runs on this Mac), and {reason}"
        )),
    }
}

/// After the proxy setting or the outbound hold changed (`before` is the
/// proxy in effect before): restart the Ollama service Froglips started, so
/// it does not keep the old route. Also run once at launch, since the service
/// outlives the app.
pub fn ollama_after_proxy_change(before: Option<String>) {
    if crate::net::proxy_url() != before {
        ollama_service::restart_in_background("the proxy setting changed");
    }
}

/// At launch: the Ollama service Froglips started earlier may have another
/// proxy setting than this launch uses.
pub fn ollama_check_at_launch() {
    ollama_service::restart_in_background("launch");
}

/// Whether the backend liveness probe is enabled (item 5). Reads the
/// `backend_liveness_probe` setting; absent/None => enabled (default on).
///
/// The watcher calls this on every ~2s poll tick while a backend is ready, so
/// the value is kept for `LIVENESS_FLAG_TTL` instead of reading the settings
/// file each time.
fn liveness_probe_enabled() -> bool {
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    const LIVENESS_FLAG_TTL: Duration = Duration::from_secs(30);
    // (last_read_instant, cached_value). PLMutex keeps this lock-cheap and
    // poison-free; contention is nil (only the single watcher task calls it).
    static CACHE: OnceLock<PLMutex<Option<(Instant, bool)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| PLMutex::new(None));

    let mut guard = cache.lock();
    if let Some((at, val)) = *guard {
        if at.elapsed() < LIVENESS_FLAG_TTL {
            return val;
        }
    }
    let val = crate::settings::load_plain()
        .backend_liveness_probe
        .unwrap_or(true);
    *guard = Some((Instant::now(), val));
    val
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ollama_service_starts_only_with_a_known_proxy_choice() {
        let env = |cmd: &Command| -> Vec<(String, String)> {
            cmd.as_std()
                .get_envs()
                .filter_map(|(k, v)| Some((k.to_str()?.into(), v?.to_str()?.into())))
                .collect()
        };
        // A stand-in program: the command is only built, never run, and the
        // test must not depend on ollama being installed.
        let daemon = || ollama_daemon_command_with(std::ffi::OsStr::new("/usr/bin/true"), None);
        crate::net::set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        let cmd = daemon().unwrap();
        assert!(env(&cmd).contains(&("ALL_PROXY".into(), "socks5h://127.0.0.1:9050".into())));
        // While the choice is unknown it would keep a stand-in proxy for good.
        crate::net::hold_outbound("settings could not be read");
        let err = daemon().unwrap_err().to_string();
        assert!(err.starts_with("settings could not be read"), "{err}");
        crate::net::resume_outbound();
        assert!(daemon().is_ok());
        crate::net::set_proxy(None);
    }

    #[test]
    fn ollama_cloud_tags_are_recognised() {
        for m in ["kimi-k2:cloud", "gpt-oss:120b-cloud", " Qwen3:CLOUD "] {
            assert!(is_ollama_cloud_tag(m), "{m}");
        }
        for m in ["llama3.2:3b", "cloudy-model:7b", ""] {
            assert!(!is_ollama_cloud_tag(m), "{m}");
        }
    }

    #[tokio::test]
    async fn an_ollama_cloud_chat_is_refused_while_a_proxy_is_set_and_the_service_is_not_ours() {
        // No record of a service Froglips started: whatever listens is not ours.
        crate::net::set_proxy(Some("socks5h://127.0.0.1:9050".to_string()));
        let err = check_ollama_cloud_route("kimi-k2:cloud")
            .await
            .unwrap_err()
            .to_string();
        crate::net::set_proxy(None);
        assert!(
            err.starts_with("Not sent: \"kimi-k2:cloud\" runs on Ollama Cloud"),
            "{err}"
        );
        assert!(err.contains("a proxy is set"), "{err}");
    }

    #[test]
    fn a_model_not_known_to_run_here_is_held_like_a_cloud_model() {
        let reason = "a proxy is set";
        assert!(cloud_route_refusal("llama3:8b", Some(false), reason).is_none());
        let cloud = cloud_route_refusal("gpt", Some(true), reason).unwrap();
        assert!(
            cloud.starts_with("Not sent: \"gpt\" runs on Ollama Cloud"),
            "{cloud}"
        );
        let unknown = cloud_route_refusal("gpt", None, reason).unwrap();
        assert!(unknown.contains("may run on Ollama Cloud"), "{unknown}");
        assert!(unknown.ends_with(reason), "{unknown}");
    }

    #[tokio::test]
    async fn without_a_proxy_ollama_cloud_chats_go_ahead() {
        crate::net::set_proxy(None);
        assert!(ollama_cloud_bypass().await.is_none());
        assert!(check_ollama_cloud_route("kimi-k2:cloud").await.is_ok());
    }

    #[test]
    fn the_window_is_told_when_nothing_listens_and_why_else_nothing_was_sent() {
        use crate::listener::{Holder, Refusal};
        let quiet = for_window(&Refusal::NotListening);
        assert!(quiet.not_listening);
        assert!(
            quiet
                .message
                .starts_with("Not sent to Ollama: nothing is listening on 127.0.0.1:11434"),
            "{}",
            quiet.message
        );
        let caged = for_window(&Refusal::Sandboxed(Holder {
            pid: 9,
            exe: "/tmp/x/python3".into(),
            start: (1, 2),
        }));
        assert!(!caged.not_listening && caged.message.contains("kill 9"));
        let shown = serde_json::to_value(&quiet).unwrap();
        assert_eq!(shown["notListening"], true);
        assert!(shown["message"].is_string());
        // The window's check refuses a port nothing listens on too.
        let cmd = include_str!("commands/server.rs");
        let f = &cmd[cmd.find("pub async fn ollama_listener_check(").unwrap()..];
        assert!(f[..f.find("\n}\n").unwrap()].contains("ollama_listener_verdict().await"));
    }

    #[test]
    fn every_sender_to_ollama_checks_who_listens_first() {
        fn body<'a>(file: &'a str, start: &str) -> &'a str {
            let f = &file[file.find(start).unwrap()..];
            &f[..f.find("\n}\n").unwrap()]
        }
        let qp = include_str!("quick_prompt.rs");
        let ollama = body(qp, "async fn stream_ollama(");
        let check = ollama
            .find("crate::backend_process::verify_ollama_listener()")
            .unwrap();
        assert!(check < ollama.find(".post(&url)").unwrap());
        let embedder = include_str!("embedder.rs");
        for f in ["fn ollama_has_embed_model(", "fn ollama_embed_batch("] {
            let b = body(embedder, f);
            let check = b
                .find("crate::backend_process::verify_ollama_listener_blocking()")
                .unwrap_or_else(|| panic!("{f} does not check the listener"));
            let send = b
                .find("probe_client()")
                .or_else(|| b.find("embed_client()"));
            assert!(check < send.unwrap(), "{f}");
        }
        let me = include_str!("backend_process.rs");
        let start = body(me, "    pub async fn start(");
        let check = start.find("verify_ollama_listener()").unwrap();
        assert!(check < start.find("*guard = Some(RunningServer").unwrap());
        let probe = body(me, "    pub async fn probe_responsive(");
        let check = probe.find("verify_ollama_listener()").unwrap();
        assert!(check < probe.find("/api/version").unwrap());
    }

    #[test]
    fn the_quick_prompt_checks_the_cloud_route_before_it_sends() {
        let qp = include_str!("quick_prompt.rs");
        let body = &qp[qp.find("async fn stream_ollama(").unwrap()..];
        let check = body
            .find("crate::backend_process::check_ollama_cloud_route(&model).await?;")
            .unwrap();
        assert!(check < body.find(".post(&url)").unwrap());
    }

    #[test]
    fn every_proxy_change_and_use_brings_our_ollama_service_onto_the_proxy() {
        fn body<'a>(file: &'a str, start: &str) -> &'a str {
            let f = &file[file.find(start).unwrap()..];
            &f[..f.find("\n}\n").unwrap()]
        }
        let hook = "crate::backend_process::ollama_after_proxy_change(proxy_before.clone());";
        let settings = include_str!("settings.rs");
        assert!(body(settings, "fn save_inner_with(").contains(hook));
        let misc = include_str!("commands/misc.rs");
        assert!(body(misc, "pub fn settings_set(").contains(hook));
        assert!(body(misc, "pub fn web_proxy_resume(").contains(hook));
        let lib = include_str!("lib.rs");
        assert!(lib.contains("backend_process::ollama_check_at_launch();"));
        let models = include_str!("commands/models.rs");
        let pull = body(models, "pub async fn pull_ollama_model(");
        assert!(pull.contains("crate::backend_process::ensure_ollama_service().await?;"));
        let me = include_str!("backend_process.rs");
        let start = body(me, "    pub async fn start(");
        let check = start.find("ollama_on_current_proxy().await").unwrap();
        assert!(check < start.find("TcpStream::connect(&addr)").unwrap());
    }

    #[test]
    fn restart_attempts_are_capped() {
        // First MAX_RESTART_ATTEMPTS tries are allowed...
        for done in 0..MAX_RESTART_ATTEMPTS {
            assert!(
                should_attempt_restart(done),
                "attempt {done} should proceed"
            );
        }
        // ...then the watcher must give up.
        assert!(!should_attempt_restart(MAX_RESTART_ATTEMPTS));
        assert!(!should_attempt_restart(MAX_RESTART_ATTEMPTS + 5));
    }

    #[test]
    fn restart_loop_terminates() {
        // Simulate a model that crashes on every launch: the attempt counter
        // must reach the cap and stop, never looping unbounded.
        let mut attempts = 0u32;
        while should_attempt_restart(attempts) {
            attempts += 1;
            assert!(attempts <= MAX_RESTART_ATTEMPTS, "loop exceeded cap");
        }
        assert_eq!(attempts, MAX_RESTART_ATTEMPTS);
    }

    #[test]
    fn backoff_increases_per_attempt() {
        assert_eq!(restart_backoff_secs(1), 2);
        assert_eq!(restart_backoff_secs(2), 4);
        assert_eq!(restart_backoff_secs(3), 6);
        assert!(restart_backoff_secs(2) > restart_backoff_secs(1));
    }

    #[test]
    fn unresponsive_requires_n_consecutive_failures() {
        // Below the threshold (a single GC-pause-sized blip) must NOT trip.
        for streak in 0..UNRESPONSIVE_THRESHOLD {
            assert!(
                !is_unresponsive(streak),
                "streak {streak} should be tolerated"
            );
        }
        // At and above the threshold it trips.
        assert!(is_unresponsive(UNRESPONSIVE_THRESHOLD));
        assert!(is_unresponsive(UNRESPONSIVE_THRESHOLD + 10));
    }

    #[test]
    fn unresponsive_status_is_running_not_dead() {
        // Review 2026-06-14: an unresponsive (wedged-but-alive) backend must be
        // reported as running with the correct host/port — NOT process-dead with
        // an empty host and port 0. Mirror emit_unresponsive's status build
        // (live_status + ready=false override) and assert the live shape.
        let st = ServerState::default();
        st.ready.store(true, Ordering::Release); // backend was ready before wedging

        // ollama path: external daemon, port still open.
        let mut s = st.live_status("llama3", "ollama");
        s.ready = false;
        assert!(
            s.running,
            "wedged backend is alive, must report running:true"
        );
        assert!(!s.ready, "wedged backend is not ready");
        assert_eq!(s.host, OLLAMA_HOST, "host must be preserved, not empty");
        assert_eq!(s.port, OLLAMA_PORT, "port must be preserved, not 0");
        assert_eq!(s.model.as_deref(), Some("llama3"));
        assert_eq!(s.backend.as_deref(), Some("ollama"));

        // mlx path: our child, on the port it got for this launch.
        assert!(st.publish(0, MlxEndpoint::new(50123, "secret".into())));
        let mut m = st.live_status("phi3", "mlx");
        m.ready = false;
        assert!(m.running);
        assert_eq!(m.host, MLX_HOST);
        assert_eq!(m.port, 50123);

        // Contrast: dead_status IS the empty/zeroed shape — what we must NOT use.
        let dead = st.dead_status();
        assert!(!dead.running);
        assert_eq!(dead.host, "");
        assert_eq!(dead.port, 0);
    }

    #[test]
    fn a_wedged_backend_reports_one_steady_not_ready_status() {
        let st = ServerState::default();
        st.ready.store(true, Ordering::Release);
        st.unresponsive_streak
            .store(UNRESPONSIVE_THRESHOLD - 1, Ordering::Release);
        assert!(st.live_status("llama3", "ollama").ready);
        st.unresponsive_streak
            .store(UNRESPONSIVE_THRESHOLD, Ordering::Release);
        let first = st.live_status("llama3", "ollama");
        assert!(first.running && !first.ready && first.last_error.is_some());
        st.unresponsive_streak
            .store(UNRESPONSIVE_THRESHOLD + 5, Ordering::Release);
        assert!(st.live_status("llama3", "ollama") == first);
    }

    #[tokio::test]
    async fn a_failing_probe_keeps_the_restart_count() {
        let st = ServerState::default();
        *st.inner.lock().await = Some(RunningServer {
            child: None,
            model: "m".into(),
            backend: "mlx".into(),
        });
        st.ready.store(true, Ordering::Release);
        assert!(st.crash_budget_renews().await);
        st.unresponsive_streak.store(1, Ordering::Release);
        assert!(!st.crash_budget_renews().await);
        st.unresponsive_streak.store(0, Ordering::Release);
        st.ready.store(false, Ordering::Release);
        assert!(!st.crash_budget_renews().await);
    }

    #[test]
    fn unresponsive_streak_simulation() {
        // Pure simulation of the watcher's streak accounting: a success resets
        // the streak, so two failures then a success then two more failures
        // never trips the 3-consecutive threshold.
        let mut streak = 0u32;
        let observe = |streak: &mut u32, responsive: bool| -> bool {
            if responsive {
                *streak = 0;
            } else {
                *streak += 1;
            }
            is_unresponsive(*streak)
        };
        assert!(!observe(&mut streak, false)); // 1
        assert!(!observe(&mut streak, false)); // 2
        assert!(!observe(&mut streak, true)); // reset → 0
        assert!(!observe(&mut streak, false)); // 1
        assert!(!observe(&mut streak, false)); // 2
        assert!(observe(&mut streak, false)); // 3 → trips
                                              // Three back-to-back from a clean slate trips exactly at the 3rd.
        let mut s2 = 0u32;
        assert!(!observe(&mut s2, false));
        assert!(!observe(&mut s2, false));
        assert!(observe(&mut s2, false));
    }
    async fn with_mlx(launch: mlx_server::Launch) -> Arc<ServerState> {
        let state = Arc::new(ServerState::default());
        let generation = state.invalidate();
        let server = state.spawn_mlx(launch, generation).await.unwrap();
        *state.inner.lock().await = Some(server);
        state
    }

    #[tokio::test]
    async fn mlx_is_ready_only_once_our_own_child_answers() {
        let Some(fixture) = mlx_server::test_support::Fixture::new() else {
            return;
        };
        let state = with_mlx(fixture.launch("test/plain", None)).await;
        assert!(!state.status().await.ready);
        assert_eq!(state.status().await.port, 0);

        let endpoint = state.mlx_endpoint("test/plain").await.unwrap().unwrap();
        let status = state.status().await;
        assert!(status.running && status.ready);
        assert_eq!(status.port, endpoint.port);
        assert!(state.probe_responsive("mlx").await);
        // Another model is not served by this server.
        assert!(state.mlx_endpoint("test/other").await.unwrap().is_none());

        state.stop().await;
        assert!(state.mlx_endpoint("test/plain").await.is_err());
        assert!(!state.status().await.ready);
        assert!(!endpoint.is_ours().await);
    }

    /// The first outcome that is not Idle: a child that has given its answer
    /// can take a moment longer to exit.
    async fn next_outcome(state: &ServerState) -> WatchOutcome {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            match state.poll().await {
                WatchOutcome::Idle if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                outcome => return outcome,
            }
        }
    }

    #[tokio::test]
    async fn a_refused_model_reports_its_reason_and_is_not_a_crash() {
        let Some(fixture) = mlx_server::test_support::Fixture::new() else {
            return;
        };
        let state = with_mlx(fixture.launch("test/own-code", None)).await;
        assert!(state.mlx_endpoint("test/own-code").await.is_err());
        match next_outcome(&state).await {
            WatchOutcome::StartFailed { model, reason, .. } => {
                assert_eq!(model, "test/own-code");
                assert!(reason.contains("its own Python code"), "{reason}");
            }
            _ => panic!("expected StartFailed"),
        }
        assert!(!state.status().await.running);
    }

    #[tokio::test]
    async fn a_killed_mlx_child_is_a_crash() {
        let Some(fixture) = mlx_server::test_support::Fixture::new() else {
            return;
        };
        let state = with_mlx(fixture.launch("test/plain", None)).await;
        state.mlx_endpoint("test/plain").await.unwrap().unwrap();
        {
            let mut guard = state.inner.lock().await;
            kill_child(guard.as_mut().unwrap().child.as_mut().unwrap()).await;
        }
        // status() reports the death but leaves it for the watcher.
        assert!(!state.status().await.running);
        assert!(matches!(
            next_outcome(&state).await,
            WatchOutcome::Crashed { .. }
        ));
        assert!(matches!(state.poll().await, WatchOutcome::Idle));
    }

    #[tokio::test]
    async fn a_server_that_never_proves_itself_is_stopped_with_a_reason() {
        let listener = tokio::net::TcpListener::bind((MLX_HOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                drop(socket);
            }
        });
        let ready = format!(r#"echo '{{"event": "ready", "port": {port}}}'; exec sleep 60"#);
        let mut child = Command::new("/bin/sh")
            .args(["-c", &ready])
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let state = Arc::new(ServerState::default());
        let generation = state.invalidate();
        *state.inner.lock().await = Some(RunningServer {
            child: Some(crate::mlx_server::ServerChild::unmarked(child)),
            model: "org/m".into(),
            backend: "mlx".into(),
        });
        state.await_ready(stdout, "secret".into(), generation, "org/m".into());

        let wait = state.mlx_endpoint("org/m");
        let e = tokio::time::timeout(std::time::Duration::from_secs(30), wait)
            .await
            .expect("waited forever")
            .unwrap_err()
            .to_string();
        assert!(e.contains("did not prove"), "{e}");
        assert!(!state.status().await.ready);
        match state.poll().await {
            WatchOutcome::StartFailed { reason, .. } => assert_eq!(reason, e),
            _ => panic!("expected StartFailed"),
        }
    }

    #[test]
    fn a_stale_start_cannot_publish_its_server() {
        let state = ServerState::default();
        let old = state.invalidate();
        let current = state.invalidate();
        assert!(!state.publish(old, MlxEndpoint::new(1, "old".into())));
        assert!(!state.ready.load(Ordering::Acquire));
        assert!(state.publish(current, MlxEndpoint::new(2, "new".into())));
        assert_eq!(state.live_status("m", "mlx").port, 2);
    }

    #[test]
    fn a_later_request_supersedes_an_earlier_one() {
        let state = ServerState::default();
        let first = state.begin_request();
        assert!(state.is_latest_request(first));
        state.begin_request();
        assert!(!state.is_latest_request(first));
    }
}
