//! Makes a copy of a downloaded Hugging Face model that no longer refuses
//! requests (`abliterate.py` does the work). One job runs at a time. It belongs
//! to the app, not to the page that started it, so every change of its state
//! goes out as an event with the whole state, and a page opened later asks for
//! it with [`status`].

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{anyhow, bail, Context, Result};
use tauri::Emitter;

use crate::mlx_server::{self, Engine};

const SCRIPT: &str = include_str!("abliterate.py");
pub const PROGRESS_EVENT: &str = "abliterate-progress";

/// Under this id [`stop`] ends the job.
const JOB: &str = "froglips-abliterate";

/// Owner name of the copies. Hugging Face has no such account.
pub const OWN: &str = "froglips-local";

/// Folder in the model cache for a copy that is still being written. It does
/// not look like a model there.
const MAKING: &str = "froglips-making";

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub running: bool,
    pub source: String,
    pub target: String,
    /// What it does now: `download`, or a step `abliterate.py` names.
    pub step: String,
    pub done: u32,
    pub total: u32,
    pub outcome: Option<Outcome>,
    pub error: Option<String>,
}

/// Test requests before and after.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct Outcome {
    pub asked: u32,
    pub refused_before: u32,
    pub refused_after: u32,
    /// Ordinary requests the copy refuses.
    pub ordinary_refused: u32,
    /// How far the answers to ordinary requests moved (0 is not at all).
    pub change: Option<f64>,
}

#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
enum Report {
    Step { step: String, done: u32, total: u32 },
    Done(Outcome),
    Failed { reason: String },
}

static STATUS: Mutex<Option<JobStatus>> = Mutex::new(None);

fn job() -> std::sync::MutexGuard<'static, Option<JobStatus>> {
    STATUS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub fn status() -> Option<JobStatus> {
    job().clone()
}

fn update(app: &tauri::AppHandle, change: impl FnOnce(&mut JobStatus)) {
    let now = {
        let mut job = job();
        let Some(status) = job.as_mut() else { return };
        change(status);
        status.clone()
    };
    let _ = app.emit(PROGRESS_EVENT, now);
}

/// What the page shows before a job starts.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub target: String,
    pub downloaded: bool,
    /// Bytes of the model's weights.
    pub size: Option<u64>,
    /// Free space where models are kept.
    pub free: Option<u64>,
    pub memory: Option<u64>,
    /// Its numbers are already packed small, so the copy is too.
    pub packed: bool,
    /// Why it cannot be done.
    pub problem: Option<String>,
}

/// The copy's name in the model list.
fn target_id(source: &str, bits: Option<u8>) -> String {
    let name = source.rsplit('/').next().unwrap_or(source);
    let bits = bits.map(|b| format!("-{b}bit")).unwrap_or_default();
    format!("{OWN}/{name}-abliterated{bits}")
}

/// `size` is what the model weighs on Hugging Face; it counts only while the
/// model is not downloaded.
pub fn plan(source: &str, bits: Option<u8>, size: Option<u64>) -> Result<Plan> {
    crate::commands::validate_hf_repo(source).map_err(|e| anyhow!(e))?;
    if bits.is_some_and(|b| b != 4 && b != 8) {
        bail!("a copy can be packed to 4 or 8 bits only");
    }
    let hub = crate::models::hf_hub_dir();
    let downloaded = mlx_server::looks_complete(&hub, source);
    let dir = crate::models::hf_snapshot_dir(&hub, source).filter(|_| downloaded);
    let packed = dir.as_deref().is_some_and(is_packed);
    let mut plan = Plan {
        target: target_id(source, bits.filter(|_| !packed)),
        downloaded,
        size: dir.as_deref().map(weights_size).or(size),
        free: free_space(&hub),
        memory: memory_size(),
        packed,
        problem: None,
    };
    plan.problem = problem(&plan, &hub, bits);
    Ok(plan)
}

fn problem(plan: &Plan, hub: &Path, bits: Option<u8>) -> Option<String> {
    if model_dir(hub, &plan.target).exists() {
        return Some(format!(
            "{} is already in your model list. Delete it there to make it again.",
            plan.target
        ));
    }
    let size = plan.size?;
    if plan.memory.is_some_and(|m| size > m / 10 * 8) {
        return Some(format!(
            "The whole model has to fit in memory: it takes {} and this Mac has {}.",
            gigabytes(size),
            gigabytes(plan.memory?)
        ));
    }
    let download = if plan.downloaded { 0 } else { size };
    let needed = download.saturating_add(needed_space(size, bits.filter(|_| !plan.packed)));
    if plan.free.is_some_and(|f| f < needed) {
        return Some(format!(
            "This needs {} of free disk space, and {} is free.",
            gigabytes(needed),
            gigabytes(plan.free?)
        ));
    }
    None
}

/// Disk space for the copy, with room to spare. Full-size numbers have 16 bits.
fn needed_space(size: u64, bits: Option<u8>) -> u64 {
    let copy = match bits {
        // 0.5 bits more for the scales of each group.
        Some(b) => size / 32 * (2 * u64::from(b) + 1),
        None => size,
    };
    copy.saturating_add(copy / 10).saturating_add(1 << 30)
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

fn is_packed(dir: &Path) -> bool {
    crate::util::read_capped(&dir.join("config.json"), crate::util::MODEL_JSON_CAP)
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .is_some_and(|c| c.get("quantization").is_some_and(|q| !q.is_null()))
}

fn weights_size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".safetensors"))
        .filter_map(|e| std::fs::metadata(e.path()).ok())
        .map(|m| m.len())
        .sum()
}

fn free_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let dir = dir.ancestors().find(|d| d.exists())?;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a valid path string and a buffer of the right type.
    let ok = unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) } == 0;
    // SAFETY: filled in by the call above when it succeeded.
    let info = ok.then(|| unsafe { info.assume_init() })?;
    Some(u64::from(info.f_bavail) * info.f_frsize)
}

fn memory_size() -> Option<u64> {
    let mut size = 0u64;
    let mut len = std::mem::size_of::<u64>();
    // SAFETY: a valid name, and an 8-byte buffer with its length.
    let failed = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&raw mut size).cast(),
            &raw mut len,
            std::ptr::null_mut(),
            0,
        )
    } != 0;
    (!failed && size > 0).then_some(size)
}

fn model_dir(hub: &Path, id: &str) -> PathBuf {
    hub.join(format!("models--{}", id.replace('/', "--")))
}

/// Starts the job and returns at once.
pub fn start(app: tauri::AppHandle, source: String, bits: Option<u8>) -> Result<()> {
    let plan = plan(&source, bits, None)?;
    if let Some(problem) = plan.problem {
        bail!(problem);
    }
    {
        let mut job = job();
        if job.as_ref().is_some_and(|j| j.running) {
            bail!("another copy is being made; wait for it or stop it first");
        }
        *job = Some(JobStatus {
            running: true,
            source: source.clone(),
            target: plan.target.clone(),
            step: if plan.downloaded { "load" } else { "download" }.into(),
            ..JobStatus::default()
        });
    }
    tauri::async_runtime::spawn(async move {
        let work = async { run(&app, &source, bits).await.map_err(|e| format!("{e:#}")) };
        let result = crate::download_registry::stoppable(JOB, work).await;
        update(&app, |j| {
            j.running = false;
            match result {
                Ok(outcome) => j.outcome = Some(outcome),
                Err(e) if e == crate::download_registry::STOPPED => {
                    j.error = Some("Stopped. Nothing was changed.".into());
                }
                Err(e) => j.error = Some(e),
            }
        });
    });
    Ok(())
}

/// The model a running job reads.
pub fn in_use(id: &str) -> bool {
    status().is_some_and(|j| j.running && j.source == id)
}

/// Removes a half-written copy the app left when it ended during a job.
pub fn sweep_left_over() {
    let _ = std::fs::remove_dir_all(crate::models::hf_hub_dir().join(MAKING));
}

pub fn stop() -> bool {
    // A download it waits for ends too; what has arrived is kept.
    if let Some(j) = status().filter(|j| j.running && j.step == "download") {
        crate::download_registry::stop(&j.source);
    }
    crate::download_registry::stop(JOB)
}

async fn run(app: &tauri::AppHandle, source: &str, bits: Option<u8>) -> Result<Outcome> {
    crate::commands::models::complete_hf_download(source)
        .await
        .map_err(|e| anyhow!(e))?;
    // Now that its files are here: is there room, and is the name still free?
    let plan = plan(source, bits, None)?;
    if let Some(problem) = plan.problem {
        bail!(problem);
    }
    update(app, |j| {
        j.step = "load".into();
        j.target.clone_from(&plan.target);
    });
    let hub = crate::models::hf_hub_dir();
    let (engine, python) = mlx_server::model_python(&hub, source)?;
    let copy = make(engine, &python, &hub, source, bits, |step, done, total| {
        update(app, |j| {
            j.step = step;
            j.done = done;
            j.total = total;
        });
    })
    .await?;
    copy.publish(&hub, &plan.target)?;
    Ok(copy.outcome)
}

/// A finished copy in its own folder; dropping it removes the folder unless it
/// was moved into the model list.
#[derive(Debug)]
struct Copy {
    dir: Making,
    outcome: Outcome,
}

#[derive(Debug)]
struct Making(PathBuf);

impl Drop for Making {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Making {
    /// A new folder. What an earlier job left behind when the app quit goes.
    fn new(hub: &Path) -> Result<Self> {
        let all = hub.join(MAKING);
        let _ = std::fs::remove_dir_all(&all);
        let dir = all.join(&mlx_server::random_hex()?[..40]);
        std::fs::create_dir_all(&dir).context("could not make a folder for the copy")?;
        Ok(Self(std::fs::canonicalize(&dir)?))
    }
}

impl Copy {
    /// Puts the copy into the model cache the way a download would be there.
    fn publish(&self, hub: &Path, id: &str) -> Result<()> {
        let model = model_dir(hub, id);
        let revision = self
            .dir
            .0
            .file_name()
            .context("the copy has no name")?
            .to_string_lossy()
            .into_owned();
        std::fs::create_dir_all(model.join("snapshots"))?;
        std::fs::create_dir_all(model.join("refs"))?;
        std::fs::rename(&self.dir.0, model.join("snapshots").join(&revision))
            .context("could not move the copy into the model list")?;
        std::fs::write(model.join("refs/main"), revision)?;
        if !mlx_server::looks_complete(hub, id) {
            let _ = std::fs::remove_dir_all(&model);
            bail!("the copy is not complete");
        }
        Ok(())
    }
}

async fn make(
    engine: Engine,
    python: &Path,
    hub: &Path,
    source: &str,
    bits: Option<u8>,
    on_step: impl Fn(String, u32, u32),
) -> Result<Copy> {
    let from = crate::models::hf_snapshot_dir(hub, source).context("the model is not here")?;
    let dir = Making::new(hub)?;
    let boot = serde_json::json!({
        "source": format!("{}{SCRIPT}", mlx_server::guard_rules(engine)),
        "token": "",
        "origins": [],
        "model": source,
        "blocked_dirs": [hub],
        "source_dir": from,
        "target_dir": &dir.0,
        "bits": bits,
    });
    let mut cmd = mlx_server::guarded_command_writing(python, &dir.0);
    cmd.env("HF_HUB_CACHE", hub);
    let mut child = mlx_server::spawn_guarded(cmd, &boot).await?;
    let stdout = child.stdout.take().context("no output from the program")?;
    let stderr = child.stderr.take().context("no output from the program")?;
    let mut end: Option<Result<Outcome>> = None;
    let words = tokio::spawn(async move {
        let mut last = String::new();
        mlx_server::for_each_line(stderr, |line| {
            if !line.trim().is_empty() {
                last = line;
            }
            true
        })
        .await;
        last
    });
    mlx_server::for_each_line(stdout, |line| {
        match serde_json::from_str(&line) {
            Ok(Report::Step { step, done, total }) => on_step(step, done, total),
            Ok(Report::Done(outcome)) => end = Some(Ok(outcome)),
            Ok(Report::Failed { reason }) => end = Some(Err(anyhow!(reason))),
            Err(_) => {}
        }
        end.is_none()
    })
    .await;
    match end {
        Some(end) => Ok(Copy { dir, outcome: end? }),
        None => {
            let why = match child.wait().await {
                Ok(status) => status.to_string(),
                Err(e) => e.to_string(),
            };
            let last_words = words.await.unwrap_or_default();
            bail!(
                "the program stopped before it was done ({why}). {}",
                if last_words.is_empty() {
                    "The Mac may have run out of memory; close other models and try again."
                } else {
                    last_words.as_str()
                }
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_are_named_after_their_source() {
        assert_eq!(
            target_id("Qwen/Qwen3-8B", None),
            "froglips-local/Qwen3-8B-abliterated"
        );
        assert_eq!(
            target_id("Qwen/Qwen3-8B", Some(4)),
            "froglips-local/Qwen3-8B-abliterated-4bit"
        );
        for bits in [None, Some(4), Some(8)] {
            crate::commands::validate_hf_repo(&target_id("a/b.c_d", bits)).unwrap();
        }
    }

    #[test]
    fn a_copy_that_does_not_fit_is_refused_before_it_starts() {
        let hub = tempfile::tempdir().unwrap();
        let plan = |size: u64, free: u64| Plan {
            target: "froglips-local/x-abliterated".into(),
            size: Some(size),
            free: Some(free),
            memory: Some(128 << 30),
            downloaded: true,
            ..Plan::default()
        };
        const G: u64 = 1_000_000_000;
        let said = |p: &Plan, bits| problem(p, hub.path(), bits).unwrap_or_default();
        assert_eq!(said(&plan(60 * G, 100 * G), None), "");
        assert!(said(&plan(120 * G, 900 * G), None).contains("memory"));
        assert!(said(&plan(60 * G, 50 * G), None).contains("disk"));
        // Packed to 4 bits it is about a quarter of the size.
        assert_eq!(said(&plan(60 * G, 25 * G), Some(4)), "");
        // One that is not here yet needs room for the download too.
        let away = Plan {
            downloaded: false,
            ..plan(60 * G, 100 * G)
        };
        assert!(said(&away, None).contains("disk"));
        std::fs::create_dir(model_dir(hub.path(), &plan(1, 1).target)).unwrap();
        assert!(said(&plan(G, 100 * G), None).contains("already"));
    }

    #[test]
    fn this_mac_is_measured() {
        assert!(memory_size().unwrap() > 1 << 30);
        assert!(free_space(Path::new("/tmp/not/there")).unwrap() > 0);
    }

    #[test]
    fn reports_are_read() {
        let read = |s: &str| serde_json::from_str::<Report>(s).unwrap();
        assert_eq!(
            read(r#"{"event":"step","step":"read","done":1,"total":96}"#),
            Report::Step {
                step: "read".into(),
                done: 1,
                total: 96
            }
        );
        let Report::Done(outcome) = read(
            r#"{"event":"done","asked":16,"refused_before":15,"refused_after":1,"ordinary_refused":0,"change":null}"#,
        ) else {
            panic!("not read")
        };
        assert_eq!((outcome.refused_before, outcome.refused_after), (15, 1));
        let shown = serde_json::to_value(&outcome).unwrap();
        assert_eq!(shown["refusedBefore"], 15);
    }

    #[test]
    fn a_finished_copy_joins_the_model_list_and_leftovers_go() {
        let hub = tempfile::tempdir().unwrap();
        let left = Making::new(hub.path()).unwrap();
        std::fs::write(left.0.join("x"), "x").unwrap();
        let dir = Making::new(hub.path()).unwrap();
        assert!(!left.0.exists());
        for (name, text) in [
            ("config.json", "{}"),
            ("tokenizer.json", "{}"),
            ("model.safetensors", ""),
        ] {
            std::fs::write(dir.0.join(name), text).unwrap();
        }
        let outcome = Outcome {
            asked: 1,
            refused_before: 1,
            refused_after: 0,
            ordinary_refused: 0,
            change: None,
        };
        let id = "froglips-local/x-abliterated";
        let copy = Copy { dir, outcome };
        copy.publish(hub.path(), id).unwrap();
        drop(copy);
        assert!(mlx_server::looks_complete(hub.path(), id));
        // One that lacks files does not stay in the list.
        let copy = Copy {
            dir: Making::new(hub.path()).unwrap(),
            outcome: Outcome {
                asked: 1,
                refused_before: 1,
                refused_after: 0,
                ordinary_refused: 0,
                change: None,
            },
        };
        assert!(copy.publish(hub.path(), "froglips-local/y").is_err());
        assert!(!model_dir(hub.path(), "froglips-local/y").exists());
    }

    /// The program itself, in each installed server and under its sandbox: a
    /// folder that is no model gives a reason, not a hang.
    #[tokio::test]
    async fn the_program_reports_why_it_cannot_start() {
        for engine in Engine::ALL {
            let hub = tempfile::tempdir().unwrap();
            let hub = std::fs::canonicalize(hub.path()).unwrap();
            let Ok(python) = mlx_server::installed_python(engine) else {
                eprintln!("skipped: {engine:?} is not installed");
                continue;
            };
            let snapshot = model_dir(&hub, "a/b").join("snapshots/abc");
            std::fs::create_dir_all(&snapshot).unwrap();
            std::fs::create_dir_all(model_dir(&hub, "a/b").join("refs")).unwrap();
            std::fs::write(model_dir(&hub, "a/b").join("refs/main"), "abc").unwrap();
            std::fs::write(snapshot.join("config.json"), r#"{"model_type":"none"}"#).unwrap();
            let steps = std::sync::Mutex::new(Vec::new());
            let e = make(engine, &python, &hub, "a/b", None, |s, _, _| {
                steps.lock().unwrap().push(s);
            })
            .await
            .unwrap_err();
            assert_eq!(*steps.lock().unwrap(), ["load"], "{engine:?}: {e:#}");
            assert!(!format!("{e:#}").contains("stopped before"), "{e:#}");
            assert_eq!(
                std::fs::read_dir(hub.join(MAKING)).unwrap().count(),
                0,
                "the folder of a failed copy stayed"
            );
        }
    }

    /// Several directions leave packed weights together: taking out one must
    /// not bring back another, also when all lean on the same few channels.
    #[test]
    fn packed_weights_lose_every_direction() {
        let Ok(python) = mlx_server::installed_python(Engine::Lm) else {
            eprintln!("skipped: mlx-lm is not installed");
            return;
        };
        let (functions, _) = SCRIPT.split_once("\ntry:\n    run()").unwrap();
        let check = r#"
import types
import mlx.nn as nn
mx.random.seed(7)
wide = 1024
rows = mx.random.normal((4, wide))
rows[:, :12] *= 25
basis = at_right_angles(rows)
# On the CPU: the GPU of newer Macs multiplies a little less exactly.
square = mx.matmul(basis, basis.T, stream=mx.cpu)
assert mx.max(mx.abs(square - mx.eye(4))).item() < 1e-5
for output in (True, False):
    for bits in (2, 4, 8):
        layer = nn.QuantizedLinear.from_linear(nn.Linear(wide, wide, bias=False), 64, bits)
        full = lambda: mx.dequantize(layer.weight, layer.scales, layer.biases, group_size=64, bits=bits)
        left = lambda: mx.linalg.norm(basis @ full() if output else full() @ basis.T).item()
        before, old = left(), full()
        edit(layer, basis, output)
        moved = (mx.linalg.norm(full() - old) / mx.linalg.norm(old)).item()
        print(output, bits, "left", left() / before, "moved", moved)
        assert left() < 0.05 * before
        assert moved < (0.6 if bits == 2 else 0.2)
"#;
        let program = format!(
            "import types\nutils = types.SimpleNamespace(__name__='mlx_lm.utils')\n\
             _boot = {{'source_dir': '/', 'target_dir': '/'}}\n{functions}\n{check}"
        );
        let out = std::process::Command::new(python)
            .args(["-I", "-c", &program])
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        let why = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{said}{why}");
        eprintln!("{said}");
    }

    /// Makes a real copy when named a downloaded model, with the installed
    /// server for its type: FROGLIPS_TEST_ABLITERATE=<org/name>. It joins the
    /// model list.
    #[tokio::test]
    async fn an_installed_model_loses_its_refusals() {
        let Ok(source) = std::env::var("FROGLIPS_TEST_ABLITERATE") else {
            return;
        };
        let hub = crate::models::hf_hub_dir();
        let id = target_id(&source, None);
        assert!(!model_dir(&hub, &id).exists(), "{id} is there already");
        let (engine, python) = mlx_server::model_python(&hub, &source).unwrap();
        let copy = make(engine, &python, &hub, &source, None, |step, done, total| {
            if done == total {
                eprintln!("{step}");
            }
        })
        .await
        .unwrap();
        eprintln!("{engine:?} {:?}", copy.outcome);
        let o = &copy.outcome;
        assert!(o.refused_after * 4 <= o.refused_before && o.ordinary_refused == 0);
        copy.publish(&hub, &id).unwrap();
    }
}
