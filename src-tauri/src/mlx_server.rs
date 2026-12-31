//! Launches the app's own MLX model server and talks to it.
//!
//! Two servers run MLX models, and the app picks one by the model's type (see
//! [`Engine`]): `mlx_lm.server`, and `mlx_vlm.server` for the types only that
//! one knows. Each runs under a small embedded Python guard
//! (`mlx_guard_base.py` with `mlx_guard.py` or `mlx_vlm_guard.py`). Each launch
//! gets a fresh secret and a port picked by the kernel; the guard refuses every
//! request without that secret, from another browser origin, or for another
//! model. The child runs offline, with a minimal environment, inside the
//! credential sandbox, and exits when the app does.

use anyhow::{anyhow, bail, Context, Result};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

pub const MLX_HOST: &str = "127.0.0.1";

const GUARD_BASE: &str = include_str!("mlx_guard_base.py");
const LM_GUARD: &str = include_str!("mlx_guard.py");
const VLM_GUARD: &str = include_str!("mlx_vlm_guard.py");

/// The servers that run MLX models. The app shows both as MLX.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Engine {
    Lm,
    /// Knows newer model types and models that see images.
    Vlm,
}

impl Engine {
    pub(crate) const ALL: [Self; 2] = [Self::Lm, Self::Vlm];

    pub(crate) fn program(self) -> &'static str {
        match self {
            Self::Lm => "mlx_lm.server",
            Self::Vlm => "mlx_vlm.server",
        }
    }

    /// Its Python package.
    fn package(self) -> &'static str {
        match self {
            Self::Lm => "mlx_lm",
            Self::Vlm => "mlx_vlm",
        }
    }

    /// The app's own environment for it, in the home folder. They are apart:
    /// each needs its own version of MLX.
    pub(crate) fn home_dir(self) -> &'static str {
        match self {
            Self::Lm => ".venvs/mlx",
            Self::Vlm => ".venvs/mlx-vlm",
        }
    }

    fn install_command(self) -> &'static str {
        match self {
            Self::Lm => {
                "python3 -m venv ~/.venvs/mlx && ~/.venvs/mlx/bin/pip install mlx-lm"
            }
            Self::Vlm => {
                "python3 -m venv ~/.venvs/mlx-vlm && ~/.venvs/mlx-vlm/bin/pip install mlx-vlm==0.8.6"
            }
        }
    }

    fn guard(self) -> String {
        let own = match self {
            Self::Lm => LM_GUARD,
            Self::Vlm => VLM_GUARD,
        };
        format!("{GUARD_BASE}\n\n{own}")
    }

    /// Its server, the app's own environment first (see `programs.rs`).
    pub(crate) fn find(self) -> Option<PathBuf> {
        crate::programs::find(self.program())
    }

    fn script(self) -> Result<PathBuf> {
        self.find().ok_or_else(|| {
            let own =
                dirs::home_dir().map(|h| h.join(self.home_dir()).join("bin").join(self.program()));
            anyhow!(crate::programs::not_found_message(
                self.program(),
                own.as_deref(),
                &format!("Install it with: {}", self.install_command()),
            ))
        })
    }

    /// Whether this server, run by `python`, knows models of `kind` (the
    /// `model_type` of a model's settings). None when its files are not where
    /// an environment keeps them.
    fn knows(self, python: &Path, kind: &str) -> Option<bool> {
        let package = package_dir(python, self.package())?;
        let models = package.join("models");
        if !models.is_dir() {
            return None;
        }
        let named = kind
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            && !kind.starts_with('.');
        Some(
            named
                && (models.join(format!("{kind}.py")).is_file()
                    || models.join(kind).join("__init__.py").is_file()
                    || renamed(&package.join("utils.py"), kind)),
        )
    }
}

/// `package` in the environment `python` belongs to.
fn package_dir(python: &Path, package: &str) -> Option<PathBuf> {
    let lib = python.parent()?.parent()?.join("lib");
    std::fs::read_dir(lib)
        .ok()?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("python3"))
        .map(|e| e.path().join("site-packages").join(package))
        .find(|p| p.is_dir())
}

/// Whether the server loads `kind` with the code of another type: it lists
/// those in `MODEL_REMAPPING`.
fn renamed(utils: &Path, kind: &str) -> bool {
    const SOURCE_CAP: u64 = 4 * 1024 * 1024;
    let Ok(source) = crate::util::read_capped(utils, SOURCE_CAP) else {
        return false;
    };
    let source = String::from_utf8_lossy(&source);
    let Some((_, table)) = source.split_once("\nMODEL_REMAPPING = {") else {
        return false;
    };
    let table = table.split('}').next().unwrap_or_default();
    table
        .lines()
        .any(|l| l.trim_start().starts_with(&format!("\"{kind}\":")))
}

/// The server that runs a model of `kind`, and its script.
fn engine_for(repo: &str, kind: Option<&str>) -> Result<(Engine, PathBuf)> {
    let installed: Vec<(Engine, PathBuf)> = Engine::ALL
        .into_iter()
        .filter_map(|e| Some((e, e.find()?)))
        .collect();
    if installed.is_empty() {
        Engine::Lm.script()?;
    }
    let pythons = installed
        .iter()
        .map(|(e, script)| Ok((*e, python_for(script)?)))
        .collect::<Result<Vec<_>>>()?;
    let chosen = choose(repo, kind, &pythons)?;
    let script = installed.into_iter().find(|(e, _)| *e == chosen);
    script.context("the MLX server is gone")
}

/// mlx-lm unless it does not know the type, else mlx-vlm, of the `installed`
/// ones with the Python each runs under.
fn choose(repo: &str, kind: Option<&str>, installed: &[(Engine, PathBuf)]) -> Result<Engine> {
    let knows = |(engine, python): &&(Engine, PathBuf)| {
        kind.is_none_or(|k| engine.knows(python, k).unwrap_or(true))
    };
    match installed.iter().find(knows) {
        Some((engine, _)) => Ok(*engine),
        None => Err(not_known(repo, kind.unwrap_or_default(), installed)),
    }
}

fn not_known(repo: &str, kind: &str, installed: &[(Engine, PathBuf)]) -> anyhow::Error {
    let missing = Engine::ALL
        .into_iter()
        .rev()
        .find(|e| !installed.iter().any(|(i, _)| i == e));
    match missing {
        Some(engine) => anyhow!(
            "\"{repo}\" is a type of model ({kind}) that needs another part of MLX. Install it with: {}",
            engine.install_command()
        ),
        None => anyhow!(
            "MLX does not support this type of model yet ({kind}), so \"{repo}\" cannot be started. \
             A newer version of MLX may: ~/.venvs/mlx-vlm/bin/pip install -U mlx-vlm"
        ),
    }
}

/// Reads one JSON line (guard source, secret, limits) from stdin and runs it,
/// so neither the secret nor the source appears in the process arguments.
const BOOT: &str = "import sys\n\
sys.path[:] = [p for p in sys.path if p]\n\
import json\n\
_boot = json.loads(sys.stdin.buffer.readline())\n\
exec(compile(_boot['source'], '<froglips-guard>', 'exec'), {'__name__': '__main__', '_boot': _boot})";

/// `python` set up to run a guard handed over by [`spawn_guarded`].
pub(crate) fn guarded_command(python: &Path) -> Command {
    guarded(server_command(python))
}

/// [`guarded_command`] that may also write in `dir`.
pub(crate) fn guarded_command_writing(python: &Path, dir: &Path) -> Command {
    guarded(server_command_with(python, &writable(dir)))
}

fn writable(dir: &Path) -> String {
    let dir = crate::agent::shell::sbpl_quote(&dir.to_string_lossy());
    format!("(allow file-write* (subpath {dir}))\n")
}

fn guarded(mut cmd: Command) -> Command {
    cmd.args(["-E", "-u", "-c", BOOT]);
    cmd
}

/// The part of a server's guard every program that opens a model starts with:
/// the channel to the app, and only installed Python runs.
pub(crate) fn guard_rules(engine: Engine) -> String {
    let guard = engine.guard();
    let rules = guard.split(GUARD_SERVES).next();
    rules.unwrap_or_default().to_string()
}

/// First line of the guard's part for the server only.
const GUARD_SERVES: &str = "# ── Only the started model loads";

/// The Python that has this server.
#[cfg(test)]
pub(crate) fn installed_python(engine: Engine) -> Result<PathBuf> {
    python_for(&engine.script()?)
}

/// The server that knows the model and its Python, once the model may be
/// loaded.
pub(crate) fn model_python(hub: &Path, model: &str) -> Result<(Engine, PathBuf)> {
    let kind = check_model(hub, model)?;
    let (engine, script) = engine_for(model, kind.as_deref())?;
    Ok((engine, python_for(&script)?))
}

/// A model server child. Dropping it stops the server and every process that
/// carries its launch's mark (whatever it started, also one in a session of
/// its own); the app's quit and its next start after a crash stop them too.
pub struct ServerChild {
    child: Child,
    leftovers: Leftovers,
}

impl std::ops::Deref for ServerChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.child
    }
}

impl std::ops::DerefMut for ServerChild {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.child
    }
}

impl ServerChild {
    /// Stop every process the server started, now rather than when it drops.
    pub fn stop_leftovers(&self) {
        self.leftovers.stop();
    }

    /// A child started some other way, with nothing else to stop (tests).
    #[cfg(test)]
    pub(crate) fn unmarked(child: Child) -> Self {
        Self {
            child,
            leftovers: Leftovers(None),
        }
    }
}

/// When dropped, stops every process carrying the mark of a model server
/// command (see [`server_command`]), as when a caged command ends.
pub(crate) struct Leftovers(Option<crate::agent::cage::CageMark>);

impl Leftovers {
    /// For `cmd`, a [`server_command`]; nothing when it runs unsandboxed.
    pub(crate) fn of(cmd: &Command) -> Self {
        Self(crate::agent::cage::CageMark::of(cmd.as_std()))
    }
}

impl Leftovers {
    fn stop(&self) {
        if let Some(mark) = &self.0 {
            crate::agent::cage::stop_command(None, Some(mark));
        }
    }
}

impl Drop for Leftovers {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start a [`server_command`] whose arguments and environment are final (see
/// [`start_alone`]).
pub(crate) fn spawn_server(mut cmd: Command) -> std::io::Result<ServerChild> {
    let leftovers = Leftovers::of(&cmd);
    start_alone(&mut cmd)?;
    Ok(ServerChild {
        child: cmd.spawn()?,
        leftovers,
    })
}

/// Spawn a [`guarded_command`] and hand it `boot` (which carries the guard's
/// `source`) on stdin. Stdin stays open for as long as the child should live:
/// the guard exits when it closes, also when the app is killed outright.
pub(crate) async fn spawn_guarded(
    mut cmd: Command,
    boot: &serde_json::Value,
) -> Result<ServerChild> {
    let mut line = serde_json::to_vec(boot)?;
    line.push(b'\n');
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn_server(cmd)?;
    let mut stdin = child.stdin.take().context("no stdin for the server")?;
    tokio::time::timeout(Duration::from_secs(30), async {
        stdin.write_all(&line).await?;
        stdin.flush().await
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r.map_err(anyhow::Error::from))
    .context("the server did not read its start settings")?;
    child.stdin = Some(stdin);
    Ok(child)
}

/// Exit code the guard uses after it has reported why it cannot serve.
pub const EXIT_REFUSED: i32 = 3;

/// Where the running server listens and the secret it expects. `Debug` leaves
/// the secret out so it cannot reach a log.
#[derive(Clone)]
pub struct MlxEndpoint {
    pub port: u16,
    token: String,
}

impl std::fmt::Debug for MlxEndpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MlxEndpoint")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl MlxEndpoint {
    pub fn new(port: u16, token: String) -> Self {
        Self { port, token }
    }

    pub fn base_url(&self) -> String {
        format!("http://{MLX_HOST}:{}", self.port)
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    /// True only if the process listening on our port answers a fresh challenge
    /// with the launch secret. Any other listener fails, and never sees it.
    pub async fn is_ours(&self) -> bool {
        self.challenge().await.unwrap_or(false)
    }

    async fn challenge(&self) -> Result<bool> {
        const ANSWER_CAP: usize = 1024;
        let nonce = random_hex()?;
        let mut resp = loopback_client()
            .get(format!("{}/froglips/identity", self.base_url()))
            .header("X-Froglips-Nonce", &nonce)
            .timeout(Duration::from_secs(2))
            .send()
            .await?;
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            body.extend_from_slice(&chunk);
            if body.len() > ANSWER_CAP {
                return Ok(false);
            }
        }
        let answer: serde_json::Value = serde_json::from_slice(&body)?;
        let expected = hmac_sha256_hex(self.token.as_bytes(), nonce.as_bytes());
        Ok(answer.get("proof").and_then(|p| p.as_str()) == Some(expected.as_str()))
    }
}

/// Client for our own loopback servers: never proxied, never redirected.
pub fn loopback_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::fixed::fixed_client(
            crate::net::loopback_client_builder().redirect(reqwest::redirect::Policy::none()),
        )
    })
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn random_hex() -> Result<String> {
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|e| anyhow!("no randomness available: {e}"))?;
    Ok(to_hex(&raw))
}

fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    let mut block = [0u8; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner = Sha256::new()
        .chain_update(block.map(|b| b ^ 0x36))
        .chain_update(message)
        .finalize();
    let outer = Sha256::new()
        .chain_update(block.map(|b| b ^ 0x5c))
        .chain_update(inner)
        .finalize();
    to_hex(&outer)
}

/* ── Model files ──────────────────────────────────────────────────────── */

/// A model's JSON settings file, read within [`crate::util::MODEL_JSON_CAP`].
#[derive(Debug)]
enum ModelJson {
    /// Absent, unreadable or not JSON.
    Missing,
    /// Larger than the cap; never read into memory.
    TooLarge,
    Found(serde_json::Value),
}

fn read_model_json(path: &Path) -> ModelJson {
    match crate::util::read_capped(path, crate::util::MODEL_JSON_CAP) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_or(ModelJson::Missing, ModelJson::Found),
        Err(e) if e.kind() == std::io::ErrorKind::FileTooLarge => ModelJson::TooLarge,
        Err(_) => ModelJson::Missing,
    }
}

/// The settings files a start reads, by name.
const MODEL_JSON_FILES: &[&str] = &["config.json", "model.safetensors.index.json"];

/// The model's type (`model_type`), or an error unless `repo` is a valid id, is
/// on disk, and can be loaded without running code that ships inside the model.
/// The guard applies the same rule while loading.
pub fn check_model(hub: &Path, repo: &str) -> Result<Option<String>> {
    crate::commands::validate_hf_repo(repo).map_err(|e| anyhow!("\"{repo}\": {e}"))?;
    // Never read a model while its files are still being written.
    if crate::download_registry::is_active(repo) {
        bail!("\"{repo}\" is still downloading — wait for the pull to finish, then press Start");
    }
    let not_downloaded = || {
        anyhow!(
            "\"{repo}\" is not fully downloaded. Pull it in the Model Library, then press Start"
        )
    };
    let dir = crate::models::hf_snapshot_dir(hub, repo).ok_or_else(not_downloaded)?;
    for name in MODEL_JSON_FILES {
        if matches!(read_model_json(&dir.join(name)), ModelJson::TooLarge) {
            bail!(
                "\"{repo}\" has a {name} larger than {} MiB, so Froglips will not load it",
                crate::util::MODEL_JSON_CAP / (1024 * 1024)
            );
        }
    }
    let config = match read_model_json(&dir.join("config.json")) {
        ModelJson::Found(serde_json::Value::Object(m)) => m,
        _ => return Err(not_downloaded()),
    };
    if config.get("model_file").is_some_and(|f| !f.is_null()) {
        bail!(
            "\"{repo}\" needs to run its own Python code, so Froglips will not load it. \
             Choose a version that MLX supports directly"
        );
    }
    Ok(config
        .get("model_type")
        .and_then(|t| t.as_str())
        .map(Into::into))
}

/// Whether the cached snapshot has its config, tokenizer and every weight file.
pub fn looks_complete(hub: &Path, repo: &str) -> bool {
    let Some(dir) = crate::models::hf_snapshot_dir(hub, repo) else {
        return false;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return false;
    };
    // Snapshot entries are links into the blob store; a dangling one is missing.
    let names: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().exists())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let has = |name: &str| names.iter().any(|n| n == name);
    let tokenizer = names.iter().any(|n| {
        n.starts_with("tokenizer")
            || n.starts_with("vocab.")
            || n.ends_with(".tiktoken")
            || n == "tiktoken.model"
            || n == "spiece.model"
    });
    // An oversized config is here; starting refuses it with the reason.
    let config = match read_model_json(&dir.join("config.json")) {
        ModelJson::Found(v) => v.is_object(),
        ModelJson::TooLarge => true,
        ModelJson::Missing => false,
    };
    config && tokenizer && has_all_weights(&dir, &names, has)
}

fn has_all_weights(dir: &Path, names: &[String], has: impl Fn(&str) -> bool) -> bool {
    if has("model.safetensors") {
        return true;
    }
    let shards: Vec<&String> = names
        .iter()
        .filter(|n| n.starts_with("model") && n.ends_with(".safetensors"))
        .collect();
    if shards.is_empty() {
        return false;
    }
    // An oversized index is not read; the shard names decide, and starting
    // refuses the model.
    let index = match read_model_json(&dir.join("model.safetensors.index.json")) {
        ModelJson::Found(v) => Some(v),
        _ => None,
    };
    if let Some(map) = index
        .as_ref()
        .and_then(|v| v.get("weight_map")?.as_object())
    {
        return map.values().filter_map(|f| f.as_str()).all(has);
    }
    // No index: `model-00001-of-00004.safetensors` says how many there are.
    let expected = shards
        .iter()
        .filter_map(|n| {
            n.trim_end_matches(".safetensors")
                .rsplit_once("-of-")?
                .1
                .parse()
                .ok()
        })
        .max()
        .unwrap_or(1usize);
    shards.len() >= expected
}

/* ── Finding Python ───────────────────────────────────────────────────── */

fn which(name: &str) -> Option<PathBuf> {
    crate::programs::find(name)
}

/// The Python that a pip-installed console script runs under.
pub(crate) fn python_for(script: &Path) -> Result<PathBuf> {
    let is_python = |p: &Path| {
        p.file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with("python"))
            && p.is_file()
    };
    let mut head = Vec::new();
    if let Ok(f) = std::fs::File::open(script) {
        use std::io::Read;
        let _ = f.take(4096).read_to_end(&mut head);
    }
    if let Some(p) = interpreter_in(&String::from_utf8_lossy(&head)) {
        let p = if p.is_absolute() {
            Some(p)
        } else {
            which(&p.to_string_lossy())
        };
        if let Some(p) = p.filter(|p| is_python(p)) {
            return Ok(p);
        }
    }
    let real = std::fs::canonicalize(script).unwrap_or_else(|_| script.to_path_buf());
    [script, real.as_path()]
        .iter()
        .filter_map(|s| s.parent())
        .flat_map(|dir| [dir.join("python3"), dir.join("python")])
        .find(|p| is_python(p))
        .with_context(|| {
            format!(
                "could not tell which Python runs {}. Reinstall it with: pip install -U mlx-lm",
                script.display()
            )
        })
}

use crate::programs::interpreter_in;

/* ── Child process ────────────────────────────────────────────────────── */

/// Everything a model server child may see. Built from nothing, so no key, token
/// or loader setting of the app's own environment reaches it. Models are already
/// on disk, so it never needs the network or a Hugging Face login.
fn child_env() -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = [
        "HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE",
    ]
    .iter()
    .filter_map(|k| Some((OsString::from(k), std::env::var_os(k)?)))
    .collect();
    for (k, v) in [
        ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
        ("HF_HUB_OFFLINE", "1"),
        ("TRANSFORMERS_OFFLINE", "1"),
        ("HF_HUB_DISABLE_TELEMETRY", "1"),
        ("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1"),
        ("HF_TOKEN_PATH", "/dev/null"),
    ]
    .iter()
    .chain(crate::programs::LIBRARY_CONFIG_ENV)
    {
        env.push((k.into(), v.into()));
    }
    env
}

/// Seatbelt profile for the server child: no outgoing connections, writes only
/// to scratch space (Metal keeps its shader cache there) apart from the caches
/// there that other programs load code from, and the credential stores of the security manifest unreadable. The stores are the rows the
/// shell cage denies, including the real location of any reached through a
/// link.
pub(crate) fn sandbox_profile(home: &Path) -> String {
    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let rows = crate::security_manifest::ProtectedRows::for_home(Some(home));
    let mut p = String::from(
        "(version 1)\n(allow default)\n(deny network-outbound)\n(deny file-write*)\n\
         (allow file-write* (subpath \"/private/var/folders\") (subpath \"/private/tmp\") (subpath \"/dev\"))\n\
         (deny file-read* file-write*\n",
    );
    for row in &rows.sandbox_deny {
        p.push_str(&format!(
            "  (subpath \"{}\")\n",
            quote(&row.to_string_lossy())
        ));
    }
    p.push_str(")\n");
    p.push_str(&crate::agent::cage_writes::loaded_elsewhere_rules());
    // Nor may it start work outside the cage (other apps, schedulers), use
    // the login session's disk, settings and pasteboard services, inspect
    // other processes, or look a name up through the resolver's lookup
    // service.
    p.push_str(crate::agent::shell::ESCAPE_RULES);
    p.push_str(crate::agent::shell::MAC_RULES);
    p.push_str(crate::agent::shell::SESSION_RULES);
    p.push_str(crate::agent::shell::PROCESS_RULES);
    p.push_str(crate::agent::shell::NAME_LOOKUP_SERVICE_RULE);
    p.push_str(&crate::agent::cage::server_rule());
    p
}

/// The profile, if `sandbox-exec` accepts it on this Mac. Probed once; a Mac
/// where it does not work still gets a model server, and a visible warning.
pub(crate) fn active_sandbox() -> Option<&'static str> {
    static PROFILE: OnceLock<Option<String>> = OnceLock::new();
    PROFILE
        .get_or_init(|| {
            let profile = sandbox_profile(&dirs::home_dir()?);
            let works = std::process::Command::new("/usr/bin/sandbox-exec")
                .args(["-p", &profile, "/usr/bin/true"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if !works {
                crate::diagnostics::warn_with(
                    "backend",
                    "the macOS sandbox is not available; model servers run without it",
                    serde_json::Value::Null,
                );
            }
            works.then_some(profile)
        })
        .as_deref()
}

/// A model server child: the minimal offline environment above, an empty
/// working directory, the credential sandbox when it works, stopped with the
/// app. Under the sandbox every process of it carries a mark of its own, so
/// all of them are stopped with it ([`ServerChild`], [`Leftovers`]).
pub(crate) fn server_command(program: &Path) -> Command {
    server_command_with(program, "")
}

/// [`server_command`] with `rules` after those of its sandbox.
fn server_command_with(program: &Path, rules: &str) -> Command {
    let mut cmd = match active_sandbox() {
        Some(profile) => {
            let profile = format!("{profile}{rules}");
            let profile = crate::agent::cage::CageMark::new().mark_profile(&profile);
            let mut c = Command::new(crate::agent::shell::SANDBOX_EXEC);
            c.arg("-p").arg(profile).arg(program);
            c
        }
        None => Command::new(program),
    };
    // An empty working directory, so a model id can never name a local folder.
    cmd.env_clear()
        .envs(child_env())
        .current_dir("/var/empty")
        .kill_on_drop(true);
    cmd
}

/// Called last on a [`server_command`], once its arguments and environment
/// are final: the server starts in its own session and as its own
/// responsible process, so the macOS permissions granted to the app
/// (Accessibility, Screen Recording and the others) are not lent to it.
pub(crate) fn start_alone(cmd: &mut Command) -> std::io::Result<()> {
    use crate::agent::cage::{prepare_with, EnvBase, Spawn};
    prepare_with(cmd, Spawn::Caged, EnvBase::Cleared)
}

fn python_command(python: &Path, hub: &Path) -> Command {
    let mut cmd = server_command(python);
    cmd.env("HF_HUB_CACHE", hub);
    cmd
}

/// Cached `--help` text of an installed server, used to pass only flags it
/// knows. Cached on success only, so installing it later is picked up.
async fn server_help(engine: Engine, python: &Path, script: &Path, hub: &Path) -> String {
    static LM: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();
    static VLM: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();
    let help = match engine {
        Engine::Lm => &LM,
        Engine::Vlm => &VLM,
    };
    help.get_or_try_init(|| async {
        let mut cmd = python_command(python, hub);
        cmd.arg("-E").arg(script).arg("--help").stdin(Stdio::null());
        let _leftovers = Leftovers::of(&cmd);
        start_alone(&mut cmd)?;
        let run = cmd.output();
        let out = tokio::time::timeout(Duration::from_secs(30), run).await??;
        if !out.status.success() {
            bail!("--help failed");
        }
        Ok::<_, anyhow::Error>(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .cloned()
    .unwrap_or_default()
}

/// User-chosen settings for one launch.
#[derive(Default, Clone, Debug, PartialEq)]
pub struct LaunchOptions {
    pub draft_model: Option<String>,
    pub max_tokens: Option<i64>,
}

impl LaunchOptions {
    pub fn from_settings() -> Self {
        let s = crate::settings::load_plain();
        Self {
            draft_model: s
                .mlx_draft_model
                .map(|d| d.trim().to_string())
                .filter(|d| !d.is_empty()),
            max_tokens: s.mlx_max_tokens.filter(|n| *n > 0),
        }
    }
}

/// Tuning flags, each only if the installed server lists it in `--help`:
/// larger prefill steps (faster first token), a bounded prompt cache, draft
/// decoding, and the default reply length.
fn server_flags(engine: Engine, help: &str, options: &LaunchOptions) -> Vec<String> {
    let mut flags: Vec<String> = Vec::new();
    let mut add = |flag: &str, value: &str| {
        let known = help.contains(flag);
        if known {
            flags.extend([flag.to_string(), value.to_string()]);
        }
        known
    };
    // How much of a prompt is read at a time. mlx-vlm reads fastest with 2048
    // (measured on an M5 Max: 910 tokens/s, against 761 with 4096).
    let read = if engine == Engine::Vlm {
        "2048"
    } else {
        "4096"
    };
    add("--prefill-step-size", read);
    if engine == Engine::Lm {
        add("--prompt-cache-size", "20");
        add("--prompt-cache-bytes", "32G");
        // A draft model for mlx-lm is not one mlx-vlm can use.
        if let Some(draft) = &options.draft_model {
            if add("--draft-model", draft) {
                add("--num-draft-tokens", "3");
            }
        }
    }
    if let Some(max) = options.max_tokens {
        add("--max-tokens", &max.to_string());
    }
    // Its models would not think unless each request asked for it; mlx-lm
    // leaves that to the model.
    if engine == Engine::Vlm && help.contains("--enable-thinking") {
        flags.push("--enable-thinking".into());
    }
    flags
}

/// A checked launch: the model may be loaded and its server can be started.
pub struct Launch {
    engine: Engine,
    python: PathBuf,
    hub: PathBuf,
    pub model: String,
    draft: Option<String>,
    flags: Vec<String>,
}

/// Find the installed server and check the model (and draft model) it would
/// load. Starts nothing.
pub async fn prepare(model: &str, options: &LaunchOptions) -> Result<Launch> {
    let hub = crate::models::hf_hub_dir();
    let kind = check_model(&hub, model)?;
    let (engine, script) = engine_for(model, kind.as_deref())?;
    let python = python_for(&script)?;
    let help = server_help(engine, &python, &script, &hub).await;
    let flags = server_flags(engine, &help, options);
    let draft = options
        .draft_model
        .clone()
        .filter(|_| flags.iter().any(|f| f == "--draft-model"));
    if let Some(draft) = &draft {
        check_model(&hub, draft).context("The draft model chosen in Settings cannot be used")?;
    }
    Ok(Launch {
        engine,
        python,
        hub,
        model: model.to_string(),
        draft,
        flags,
    })
}

impl Launch {
    /// Start the server and return it with its one-launch secret. It is not
    /// usable yet: wait for its `ready` event on stdout, then confirm with
    /// [`MlxEndpoint::is_ours`].
    pub async fn spawn(&self) -> Result<(ServerChild, String)> {
        let token = random_hex()?;
        let boot = serde_json::json!({
            "source": self.engine.guard(),
            "token": &token,
            "origins": app_origins(),
            "model": &self.model,
            "draft_model": &self.draft,
            "blocked_dirs": [&self.hub],
        });
        let mut cmd = guarded_command(&self.python);
        cmd.env("HF_HUB_CACHE", &self.hub)
            .args(["--model", &self.model, "--host", MLX_HOST, "--port", "0"])
            .args(&self.flags);
        let child = spawn_guarded(cmd, &boot)
            .await
            .with_context(|| format!("failed to start {}", self.python.display()))?;
        Ok((child, token))
    }
}

/// The app's own page origins: the packaged webview, and the dev server only in
/// a dev build.
fn app_origins() -> Vec<&'static str> {
    let mut origins = vec!["tauri://localhost"];
    if tauri::is_dev() {
        origins.push("http://localhost:1420");
    }
    origins
}

/// What the guard reports on its stdout.
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum GuardEvent {
    Ready { port: u16 },
    Failed { reason: String },
}

/// Longest line kept from a child; the rest of it is dropped.
const LINE_CAP: usize = 64 * 1024;

/// Feed each output line of a child to `on_line` until it returns false or the
/// output ends. Memory stays bounded however long a line gets.
pub async fn for_each_line<R: AsyncRead + Unpin>(
    mut reader: R,
    mut on_line: impl FnMut(String) -> bool,
) {
    let mut scratch = [0u8; 4096];
    let mut line: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        let n = reader.read(&mut scratch).await.unwrap_or(0);
        if n == 0 {
            if !line.is_empty() {
                on_line(String::from_utf8_lossy(&line).into_owned());
            }
            return;
        }
        for (i, part) in scratch[..n].split(|&b| b == b'\n').enumerate() {
            if i > 0 {
                let mut text = String::from_utf8_lossy(&line).into_owned();
                if truncated {
                    text.push_str(" [line truncated]");
                }
                line.clear();
                truncated = false;
                if !on_line(text) {
                    return;
                }
            }
            let take = part.len().min(LINE_CAP - line.len());
            line.extend_from_slice(&part[..take]);
            truncated |= take < part.len();
        }
    }
}

/// A stand-in `mlx_lm` package in a throwaway Python environment, so the real
/// guard, sandbox and handshake run without MLX or a model.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    const SERVER: &str = r#"
import argparse, json, os, pathlib, socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from . import utils

def snapshot(repo):
    root = pathlib.Path(os.environ["HF_HUB_CACHE"]) / ("models--" + repo.replace("/", "--"))
    return root / "snapshots" / (root / "refs" / "main").read_text()

class ModelProvider:
    def load(self, model_path, adapter_path=None, draft_model_path=None):
        for repo in (model_path, draft_model_path):
            repo = {"default_model": args.model, None: None}.get(repo, repo)
            if repo is None:
                continue
            path = snapshot(repo)
            utils.load_config(path)
            extra = path / "extra.py"
            if extra.exists():
                exec(compile(extra.read_text(), str(extra), "exec"), {})

class APIHandler(BaseHTTPRequestHandler):
    def _answer(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._answer({"path": self.path})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        provider.load(body["model"], body.get("adapters"), body.get("draft_model"))
        reached = False
        if body.get("probe_port"):
            try:
                socket.create_connection(("127.0.0.1", body["probe_port"]), 2).close()
                reached = True
            except OSError:
                pass
        self._answer({"body": body, "env": dict(os.environ), "cwd": os.getcwd(), "reached": reached})

def main():
    global args, provider
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--draft-model")
    args = parser.parse_args()
    provider = ModelProvider()
    provider.load("default_model", None, args.draft_model)
    ThreadingHTTPServer((args.host, args.port), APIHandler).serve_forever()
"#;

    const UTILS: &str = r#"
import json
def load_config(path):
    return json.loads((path / "config.json").read_text())
"#;

    /// Stand-ins for mlx_vlm and the web server it runs on.
    const VLM_APP: &str = r#"
import json, os, pathlib
from .. import utils

class ModelLoadCancelled(Exception):
    pass

def _get_cached_model(model_path, adapter_path=None, *, model_kind="auto", revision=None):
    root = pathlib.Path(os.environ["HF_HUB_CACHE"]) / ("models--" + model_path.replace("/", "--"))
    path = root / "snapshots" / (root / "refs" / "main").read_text()
    utils.load_config(path)
    extra = path / "extra.py"
    if extra.exists():
        exec(compile(extra.read_text(), str(extra), "exec"), {})

async def app(scope, receive, respond):
    body = json.loads((await receive())["body"])
    if body.get("seed"):
        _get_cached_model("test/other")
    data = json.dumps({"body": body, "env": dict(os.environ), "path": scope["path"]}).encode()
    headers = [(b"access-control-allow-origin", b"*"), (b"content-length", str(len(data)).encode())]
    await respond({"type": "http.response.start", "status": 200, "headers": headers})
    await respond({"type": "http.response.body", "body": data})
"#;

    const VLM_CLI: &str = r#"
import argparse, threading
import uvicorn
from . import app

def main():
    parser = argparse.ArgumentParser()
    for flag in ("--model", "--host", "--port"):
        parser.add_argument(flag)
    args = parser.parse_args()
    threading.Thread(target=app._get_cached_model, args=(args.model,), daemon=True).start()
    uvicorn.run(app.app, host=args.host, port=args.port)
"#;

    const UVICORN: &str = r#"
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Config:
    def __init__(self, app, **options):
        self.app = app

class Server:
    started = False

    def __init__(self, config):
        self.app = config.app

    def run(self, sockets):
        app = self.app

        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                sent = []

                async def receive():
                    return {"type": "http.request", "body": body, "more_body": False}

                async def respond(message):
                    sent.append(message)

                headers = [(k.lower().encode(), v.encode()) for k, v in self.headers.items()]
                scope = {"type": "http", "method": self.command, "path": self.path, "headers": headers}
                try:
                    asyncio.run(app(scope, receive, respond))
                except ValueError as e:
                    return self.send_error(500, str(e))
                self.send_response(sent[0]["status"])
                for k, v in sent[0]["headers"]:
                    self.send_header(k.decode(), v.decode())
                self.end_headers()
                self.wfile.write(sent[1]["body"])

            do_GET = do_POST = do_PUT = do_OPTIONS = answer

        server = ThreadingHTTPServer(sockets[0].getsockname(), Handler, bind_and_activate=False)
        server.socket = sockets[0]
        server.server_activate()
        self.started = True
        server.serve_forever()

def run(*args, **options):
    raise RuntimeError("started without the guard")
"#;

    pub(crate) struct Fixture {
        dir: tempfile::TempDir,
        python: PathBuf,
        package: PathBuf,
    }

    impl Fixture {
        /// None (the test is skipped) on a machine without Python 3.
        pub(crate) fn new() -> Option<Self> {
            let dir = tempfile::tempdir().unwrap();
            let venv = dir.path().join("venv");
            let made = std::process::Command::new("python3")
                .args(["-m", "venv", "--without-pip"])
                .arg(&venv)
                .status();
            if !made.is_ok_and(|s| s.success()) {
                eprintln!("skipped: no python3 that can make a venv");
                return None;
            }
            let lib = std::fs::read_dir(venv.join("lib")).unwrap().next()?.ok()?;
            let package = lib.path().join("site-packages/mlx_lm");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(package.join("__init__.py"), "").unwrap();
            std::fs::write(package.join("server.py"), SERVER).unwrap();
            std::fs::write(package.join("utils.py"), UTILS).unwrap();
            for (file, source) in [
                ("mlx_vlm/__init__.py", ""),
                ("mlx_vlm/utils.py", UTILS),
                ("mlx_vlm/server/__init__.py", ""),
                ("mlx_vlm/server/app.py", VLM_APP),
                ("mlx_vlm/server/cli.py", VLM_CLI),
                ("uvicorn/__init__.py", UVICORN),
            ] {
                let file = package.with_file_name(file);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, source).unwrap();
            }
            let f = Self {
                python: venv.join("bin/python3"),
                package,
                dir,
            };
            f.add_model("test/plain", "{}", &[]);
            f.add_model("test/other", "{}", &[]);
            f.add_model("test/own-code", r#"{"model_file": "net.py"}"#, &[]);
            f.add_model("test/hidden-code", "{}", &[("extra.py", "x = 1")]);
            Some(f)
        }

        /// Change the stand-in server's source: `edit` gets the default one.
        pub(crate) fn edit_server(&self, edit: impl FnOnce(&str) -> String) {
            std::fs::write(self.package.join("server.py"), edit(SERVER)).unwrap();
            // Python would run its compiled copy when size and second are equal.
            let _ = std::fs::remove_dir_all(self.package.join("__pycache__"));
        }

        pub(crate) fn hub(&self) -> PathBuf {
            self.dir.path().join("hub")
        }

        pub(crate) fn add_model(&self, repo: &str, config: &str, files: &[(&str, &str)]) {
            write_model(&self.hub(), repo, config, files);
        }

        pub(crate) fn launch_vlm(&self, model: &str) -> Launch {
            Launch {
                engine: Engine::Vlm,
                ..self.launch(model, None)
            }
        }

        /// A server's package holds these models and other names for them.
        pub(crate) fn add_types(&self, engine: Engine, models: &[&str], renamed: &str) -> PathBuf {
            let package = self.package.with_file_name(engine.package());
            std::fs::create_dir_all(package.join("models")).unwrap();
            for m in models {
                let file = package.join("models").join(m);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, "").unwrap();
            }
            let source = format!(
                "{UTILS}\nMODEL_REMAPPING = {{\n{renamed}\n}}\nOTHER = {{\n    \"no\": 1,\n}}\n"
            );
            std::fs::write(package.join("utils.py"), source).unwrap();
            self.python.clone()
        }

        pub(crate) fn launch(&self, model: &str, draft: Option<&str>) -> Launch {
            let mut flags = Vec::new();
            if let Some(d) = draft {
                flags.extend(["--draft-model".to_string(), d.to_string()]);
            }
            Launch {
                engine: Engine::Lm,
                python: self.python.clone(),
                hub: self.hub(),
                model: model.into(),
                draft: draft.map(Into::into),
                flags,
            }
        }
    }

    pub(crate) fn write_model(hub: &Path, repo: &str, config: &str, files: &[(&str, &str)]) {
        let root = hub.join(format!("models--{}", repo.replace('/', "--")));
        let snapshot = root.join("snapshots/abc123");
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::create_dir_all(root.join("refs")).unwrap();
        std::fs::write(root.join("refs/main"), "abc123").unwrap();
        std::fs::write(snapshot.join("config.json"), config).unwrap();
        for (name, text) in files {
            std::fs::write(snapshot.join(name), text).unwrap();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{write_model, Fixture};
    use super::*;
    use reqwest::{Method, StatusCode};
    use tokio::io::{AsyncBufReadExt, BufReader};

    /// A program that makes a model writes in its own folder and nowhere else.
    #[tokio::test]
    async fn only_the_folder_of_a_new_model_can_be_written() {
        if active_sandbox().is_none() {
            return;
        }
        // Not under the scratch folders, which every server may write.
        let here = std::env::current_exe().unwrap();
        let root = tempfile::tempdir_in(here.parent().unwrap()).unwrap();
        let root = std::fs::canonicalize(root.path()).unwrap();
        let (new, other) = (root.join("new model \"x\""), root.join("other"));
        std::fs::create_dir_all(&new).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let rule = writable(&new);
        for (dir, written) in [(&new, true), (&other, false)] {
            let file = dir.join("f");
            let _ = server_command_with(Path::new("/usr/bin/touch"), &rule)
                .arg(&file)
                .status()
                .await;
            assert_eq!(file.exists(), written, "{}", file.display());
        }
    }

    #[test]
    fn the_server_stays_offline_with_or_without_a_proxy() {
        let offline = || {
            let env = child_env();
            let has = |k: &str, v: &str| env.iter().any(|(a, b)| a == k && b == v);
            has("HF_HUB_OFFLINE", "1")
                && has("TRANSFORMERS_OFFLINE", "1")
                && has("OPENSSL_CONF", "/dev/null")
        };
        assert!(offline());
        crate::net::set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        assert!(offline());
        // No proxy setting reaches it: it never connects anywhere.
        assert!(!child_env()
            .iter()
            .any(|(k, _)| k.to_string_lossy().to_ascii_uppercase().contains("PROXY")));
        crate::net::set_proxy(None);
        crate::net::hold_outbound("settings could not be read");
        assert!(offline());
        crate::net::resume_outbound();
    }

    async fn first_event(child: &mut Child) -> GuardEvent {
        let mut line = String::new();
        BufReader::new(child.stdout.as_mut().unwrap())
            .read_line(&mut line)
            .await
            .unwrap();
        serde_json::from_str(&line).unwrap_or_else(|e| panic!("{e}: {line:?}"))
    }

    async fn serve(launch: Launch) -> (ServerChild, MlxEndpoint) {
        let (mut child, token) = launch.spawn().await.unwrap();
        match first_event(&mut child).await {
            GuardEvent::Ready { port } => (child, MlxEndpoint::new(port, token)),
            GuardEvent::Failed { reason } => panic!("{reason}"),
        }
    }

    /// The reason a launch is refused. `wait()` closes the child's stdin first,
    /// as when the app goes away right after reading the reason: the exit code
    /// must still say the launch was refused.
    async fn refusal(launch: Launch) -> String {
        let (mut child, _) = launch.spawn().await.unwrap();
        let GuardEvent::Failed { reason } = first_event(&mut child).await else {
            panic!("the model was served");
        };
        assert_eq!(child.wait().await.unwrap().code(), Some(EXIT_REFUSED));
        reason
    }

    #[tokio::test]
    async fn requests_need_the_secret_our_origin_and_the_started_model() {
        let Some(f) = Fixture::new() else { return };
        let (_child, server) = serve(f.launch("test/plain", Some("test/other"))).await;
        assert!(server.is_ours().await);
        let chat = format!("{}/v1/chat/completions", server.base_url());
        let send = |method: Method, headers: Vec<(&'static str, String)>, body: &'static str| {
            let mut r = loopback_client().request(method, &chat).body(body);
            for (k, v) in headers {
                r = r.header(k, v);
            }
            async move { r.send().await.unwrap() }
        };
        let auth = || ("Authorization", format!("Bearer {}", server.token()));
        let origin = |o: &str| ("Origin", o.to_string());

        // The app itself, from its own page and from Rust.
        let ok = send(
            Method::POST,
            vec![auth(), origin("tauri://localhost")],
            r#"{"model": "test/plain", "stream": true}"#,
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(
            ok.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );
        let answer: serde_json::Value = ok.json().await.unwrap();
        assert_eq!(answer["body"]["model"], "test/plain");
        assert_eq!(answer["body"]["stream"], true);
        assert!(answer["cwd"].as_str().unwrap().ends_with("/var/empty"));
        assert_eq!(answer["env"]["HF_HUB_OFFLINE"], "1");
        assert!(answer["env"].get("CARGO_MANIFEST_DIR").is_none());
        let ok = send(Method::POST, vec![auth()], "{}").await;
        assert_eq!(ok.status(), StatusCode::OK);

        // Inside the sandbox the server cannot open connections of its own.
        let elsewhere = std::net::TcpListener::bind((MLX_HOST, 0)).unwrap();
        let probe = format!(
            r#"{{"probe_port": {}}}"#,
            elsewhere.local_addr().unwrap().port()
        );
        let answer: serde_json::Value = loopback_client()
            .post(&chat)
            .bearer_auth(server.token())
            .body(probe)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(answer["reached"], active_sandbox().is_none());

        // The browser's preflight, which cannot carry the secret.
        let pre = send(Method::OPTIONS, vec![origin("tauri://localhost")], "").await;
        assert_eq!(pre.status(), StatusCode::NO_CONTENT);
        assert!(pre.headers()["access-control-allow-headers"]
            .to_str()
            .unwrap()
            .contains("Authorization"));

        let refused = [
            (Method::POST, vec![], "{}", StatusCode::UNAUTHORIZED),
            (Method::GET, vec![], "", StatusCode::UNAUTHORIZED),
            (
                Method::POST,
                vec![("Authorization", "Bearer wrong".into())],
                "{}",
                StatusCode::UNAUTHORIZED,
            ),
            (
                Method::POST,
                vec![auth(), origin("https://example.com")],
                "{}",
                StatusCode::FORBIDDEN,
            ),
            (
                Method::POST,
                vec![auth(), origin("null")],
                "{}",
                StatusCode::FORBIDDEN,
            ),
            (
                Method::OPTIONS,
                vec![origin("https://example.com")],
                "",
                StatusCode::FORBIDDEN,
            ),
            (
                Method::POST,
                vec![auth(), ("Host", "example.com".into())],
                "{}",
                StatusCode::FORBIDDEN,
            ),
            (
                Method::POST,
                vec![auth()],
                r#"{"model": "test/other"}"#,
                StatusCode::CONFLICT,
            ),
            (
                Method::POST,
                vec![auth()],
                r#"{"draft_model": "test/own-code"}"#,
                StatusCode::CONFLICT,
            ),
            (
                Method::POST,
                vec![auth()],
                r#"{"adapters": "/tmp/a"}"#,
                StatusCode::CONFLICT,
            ),
            (
                Method::PUT,
                vec![auth()],
                "",
                StatusCode::METHOD_NOT_ALLOWED,
            ),
        ];
        for (method, headers, body, expected) in refused {
            let what = format!("{method} {body} {}", headers.len());
            let resp = send(method, headers, body).await;
            assert_eq!(resp.status(), expected, "{what}");
            assert!(
                resp.headers().get("access-control-allow-origin").is_none(),
                "{what}"
            );
        }
    }

    #[tokio::test]
    async fn mlx_vlm_only_chats_with_the_started_model() {
        let Some(f) = Fixture::new() else { return };
        let (mut child, server) = serve(f.launch_vlm("test/plain")).await;
        assert!(server.is_ours().await);
        let send = |method: Method, path: &str, headers: &[(&str, &str)], body: String| {
            let mut r = loopback_client()
                .request(method, format!("{}{path}", server.base_url()))
                .body(body);
            for (k, v) in headers {
                r = r.header(*k, *v);
            }
            async move { r.send().await.unwrap() }
        };
        let bearer = format!("Bearer {}", server.token());
        let auth = ("Authorization", bearer.as_str());
        let ours = ("Origin", "tauri://localhost");
        let chat = "/v1/chat/completions";
        let with = |extra: &str| format!(r#"{{"messages": []{extra}}}"#);
        let saying =
            |part: &str| format!(r#"{{"messages": [{{"role": "user", "content": [{part}]}}]}}"#);

        let body = r#", "model": "test/plain", "chat_template_kwargs": {"enable_thinking": true, "reasoning_effort": "low"}"#;
        let ok = send(Method::POST, chat, &[auth, ours], with(body)).await;
        assert_eq!(ok.status(), StatusCode::OK);
        let allowed: Vec<_> = ok
            .headers()
            .get_all("access-control-allow-origin")
            .iter()
            .collect();
        assert_eq!(allowed, ["tauri://localhost"]);
        let answer: serde_json::Value = ok.json().await.unwrap();
        assert_eq!(
            answer["body"],
            serde_json::json!({
                "messages": [], "model": "test/plain", "context_management": [],
                "enable_thinking": true, "reasoning_effort": "low",
            })
        );
        assert_eq!(answer["env"]["APC_DISK_ENABLED"], "0");
        assert_eq!(answer["env"]["HF_HUB_OFFLINE"], "1");
        let image = r#"{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}"#;
        let ok = send(Method::POST, chat, &[auth], saying(image)).await;
        assert_eq!(ok.status(), StatusCode::OK);
        let pre = send(Method::OPTIONS, chat, &[ours], String::new()).await;
        assert_eq!(pre.status(), StatusCode::NO_CONTENT);

        let refused = [
            (chat, vec![], with(""), 401),
            ("/docs", vec![], with(""), 401),
            (chat, vec![("Authorization", "Bearer wrong")], with(""), 401),
            (chat, vec![auth, ("Origin", "null")], with(""), 403),
            (chat, vec![auth, ("Host", "example.com")], with(""), 403),
            ("/v1/responses", vec![auth], with(""), 404),
            ("/unload", vec![auth], with(""), 404),
            ("/v1/chat/completions/", vec![auth], with(""), 404),
            (chat, vec![auth], with(r#", "model": "test/other""#), 409),
            (
                chat,
                vec![auth],
                with(r#", "draft_model": "test/other""#),
                409,
            ),
            (chat, vec![auth], with(r#", "adapter_path": "/tmp/a""#), 409),
            (
                chat,
                vec![auth],
                with(r#", "context_management": [1]"#),
                400,
            ),
            (
                chat,
                vec![auth],
                with(r#", "chat_template_kwargs": {"tools": 1}"#),
                400,
            ),
            (chat, vec![auth], "[]".into(), 400),
            (chat, vec![auth], "{}".into(), 400),
            (
                chat,
                vec![auth],
                saying(r#"{"type": "image_url", "image_url": {"url": "/etc/hosts"}}"#),
                400,
            ),
            (
                chat,
                vec![auth],
                saying(r#"{"type": "image_url", "image_url": {"url": "http://127.0.0.1/a.png"}}"#),
                400,
            ),
            (
                chat,
                vec![auth],
                saying(r#"{"type": "input_audio", "input_audio": {"data": "/etc/hosts"}}"#),
                400,
            ),
            // The server itself asks for another model.
            (chat, vec![auth], with(r#", "seed": 1"#), 500),
        ];
        for (path, headers, body, expected) in refused {
            let resp = send(Method::POST, path, &headers, body.clone()).await;
            assert_eq!(resp.status().as_u16(), expected, "{path} {body}");
        }
        for method in [Method::GET, Method::PUT] {
            let resp = send(method, "/v1/models", &[auth], String::new()).await;
            assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
        }

        drop(child.stdin.take());
        tokio::time::timeout(Duration::from_secs(10), child.wait())
            .await
            .expect("the server outlived the app")
            .unwrap();
    }

    #[test]
    fn the_server_that_knows_the_type_runs_the_model() {
        let Some(f) = Fixture::new() else { return };
        let python = f.add_types(Engine::Lm, &["llama.py"], "    \"mistral\": \"llama\",");
        f.add_types(
            Engine::Vlm,
            &["llama/__init__.py", "qwen4_moe/__init__.py", "drafts/x.py"],
            "    \"seer\": \"llama\",  # another name",
        );
        let both = [(Engine::Lm, python.clone()), (Engine::Vlm, python.clone())];
        let pick = |kind, installed: &[(Engine, PathBuf)]| choose("a/b", kind, installed);
        for (kind, engine) in [
            (Some("llama"), Engine::Lm),
            (Some("mistral"), Engine::Lm),
            (None, Engine::Lm),
            (Some("qwen4_moe"), Engine::Vlm),
            (Some("seer"), Engine::Vlm),
        ] {
            assert_eq!(pick(kind, &both).unwrap(), engine, "{kind:?}");
        }
        assert_eq!(pick(Some("llama"), &both[1..]).unwrap(), Engine::Vlm);
        for kind in ["unheard_of", "drafts", "no", "../models/llama", "."] {
            let e = pick(Some(kind), &both).unwrap_err().to_string();
            assert!(e.contains("does not support"), "{kind}: {e}");
        }
        let e = pick(Some("qwen4_moe"), &both[..1]).unwrap_err().to_string();
        assert!(e.contains("pip install mlx-vlm"), "{e}");
    }

    #[tokio::test]
    async fn code_inside_a_model_never_runs() {
        let Some(f) = Fixture::new() else { return };
        for launch in [
            f.launch_vlm("test/own-code"),
            f.launch_vlm("test/hidden-code"),
            f.launch("test/own-code", None),
            f.launch("test/hidden-code", None),
            f.launch("test/plain", Some("test/own-code")),
        ] {
            let reason = refusal(launch).await;
            assert!(reason.contains("its own Python code"), "{reason}");
        }
    }

    #[tokio::test]
    async fn a_server_that_would_bypass_the_guard_is_refused() {
        let Some(f) = Fixture::new() else { return };
        let handler = "class APIHandler(BaseHTTPRequestHandler):\n";
        for (edit, hook) in [
            (
                format!("{handler}    def parse_request(self):\n        return True\n\n"),
                "parse_request",
            ),
            (
                format!("{handler}    def end_headers(self):\n        BaseHTTPRequestHandler.end_headers(self)\n\n"),
                "end_headers",
            ),
        ] {
            f.edit_server(|s| s.replace(handler, &edit));
            let reason = refusal(f.launch("test/plain", None)).await;
            assert!(reason.contains("not supported") && reason.contains(hook), "{reason}");
        }
        f.edit_server(|s| {
            format!("{s}\nclass Server(ThreadingHTTPServer):\n    def server_activate(self):\n        pass\n")
        });
        let reason = refusal(f.launch("test/plain", None)).await;
        assert!(reason.contains("server_activate"), "{reason}");
    }

    /// Past conversations get at most half of what the loaded model leaves
    /// free, the limit holds for every conversation that is kept, and a prompt
    /// is read in smaller steps when little is free.
    #[tokio::test]
    async fn what_the_model_leaves_free_sets_the_limits() {
        let Some(f) = Fixture::new() else { return };
        for (usable, model, kept, step) in [
            ("120 << 30", "100 << 30", 10_u64 << 30, 2048),
            ("120 << 30", "105 << 30", 15 << 29, 1024),
            ("120 << 30", "30 << 30", 32 << 30, 4096),
            ("10 << 30", "11 << 30", 1 << 29, 512),
            ("None", "0", 32 << 30, 4096),
        ] {
            f.edit_server(|s| {
                let own = format!(
                    "import sys, types\ncore = types.ModuleType('mlx.core')\n\
                     core.device_info = lambda: {{'max_recommended_working_set_size': {usable}}}\n\
                     core.get_active_memory = lambda: {model}\n\
                     sys.modules['mlx'] = types.SimpleNamespace(core=core)\n\
                     sys.modules['mlx.core'] = core\n\n\
                     class LRUPromptCache:\n    max_bytes = 1 << 63\n    \
                     def insert_cache(self, args):\n        \
                     return [args.prompt_cache_bytes, self.max_bytes, args.prefill_step_size]\n\n\
                     class ModelProvider:\n    \
                     cli_args = types.SimpleNamespace(prompt_cache_bytes=32 << 30, prefill_step_size=4096)\n"
                );
                s.replace("class ModelProvider:\n", &own).replace(
                    "{\"path\": self.path}",
                    "LRUPromptCache().insert_cache(provider.cli_args)",
                )
            });
            let (_child, server) = serve(f.launch("test/plain", None)).await;
            let limits: Vec<u64> = loopback_client()
                .get(format!("{}/v1/models", server.base_url()))
                .bearer_auth(server.token())
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                limits,
                [kept, kept, step],
                "{usable} with a model of {model}"
            );
        }
    }

    #[tokio::test]
    async fn a_refusal_keeps_its_exit_code_when_the_app_closes_the_pipe_meanwhile() {
        let Some(f) = Fixture::new() else { return };
        // The refused exit is slow, so the pipe closes (in `refusal`) after the
        // reason is sent and before the guard has exited.
        f.edit_server(|s| {
            format!(
                "import os as _os, time as _time\n_real_exit = _os._exit\n\n\
                 def _slow_exit(code):\n    if code == {EXIT_REFUSED}:\n        _time.sleep(1)\n    \
                 _real_exit(code)\n\n_os._exit = _slow_exit\n{s}"
            )
        });
        let reason = refusal(f.launch("test/own-code", None)).await;
        assert!(reason.contains("its own Python code"), "{reason}");
    }

    /// Whatever a model server started is stopped with it, also a process
    /// that left its session, while other programs go on.
    #[tokio::test]
    async fn what_a_model_server_started_stops_with_it() {
        if active_sandbox().is_none() {
            return;
        }
        // SAFETY: signal 0 only asks whether the process exists.
        let alive = |pid: libc::pid_t| unsafe { libc::kill(pid, 0) } == 0;
        let gone = |pid: libc::pid_t| {
            let t = std::time::Instant::now();
            while alive(pid) && t.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(50));
            }
            !alive(pid)
        };
        let mut other = std::process::Command::new("/bin/sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let script = "sleep 60 & echo $!; /usr/bin/perl -e 'use POSIX; fork and exit; POSIX::setsid(); $| = 1; print \"$$\\n\"; sleep 60' ; wait";
        let mut cmd = server_command(Path::new("/bin/sh"));
        cmd.args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        let mut child = spawn_server(cmd).unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut pids = Vec::new();
        for _ in 0..2 {
            let mut line = String::new();
            out.read_line(&mut line).await.unwrap();
            pids.push(line.trim().parse::<libc::pid_t>().unwrap());
        }
        assert!(pids.iter().all(|p| alive(*p)), "{pids:?}");
        drop(child);
        for pid in pids {
            assert!(gone(pid), "process {pid} outlived its model server");
        }
        assert!(
            other.try_wait().unwrap().is_none(),
            "another program was stopped"
        );
        let _ = other.kill();
        let _ = other.wait();
    }

    #[tokio::test]
    async fn the_server_ends_with_the_app_and_never_shows_its_secret() {
        let Some(f) = Fixture::new() else { return };
        let (mut child, server) = serve(f.launch("test/plain", None)).await;
        let args = std::process::Command::new("/bin/ps")
            .args(["-ww", "-o", "command=", "-p"])
            .arg(child.id().unwrap().to_string())
            .output()
            .unwrap();
        let args = String::from_utf8_lossy(&args.stdout).into_owned();
        assert!(args.contains("test/plain"), "{args}");
        assert!(!args.contains(server.token()));
        assert!(!format!("{server:?}").contains(server.token()));
        // It is its own responsible process: the app's permissions are not
        // lent to it.
        let pid = child.id().unwrap() as libc::pid_t;
        assert_eq!(crate::agent::cage::responsible_pid(pid), pid);

        drop(child.stdin.take());
        tokio::time::timeout(Duration::from_secs(10), child.wait())
            .await
            .expect("the server outlived the app")
            .unwrap();
    }

    #[tokio::test]
    async fn another_listener_is_never_taken_for_ours() {
        let listener = tokio::net::TcpListener::bind((MLX_HOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0u8; 4096];
            let n = socket.read(&mut request).await.unwrap();
            let body = r#"{"proof": "0000"}"#;
            let answer = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(answer.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&request[..n]).into_owned()
        });
        let server = MlxEndpoint::new(port, "the-launch-secret".into());
        assert!(!server.is_ours().await);
        assert!(!seen.await.unwrap().contains("the-launch-secret"));
    }

    /// Runs against the installed server for the model's type when pointed at a
    /// hub with a small model: FROGLIPS_TEST_MLX_HUB=<hub> FROGLIPS_TEST_MLX_MODEL=<org/name>.
    #[tokio::test]
    async fn the_installed_server_serves_through_the_guard() {
        let (Some(hub), Ok(model)) = (
            std::env::var_os("FROGLIPS_TEST_MLX_HUB"),
            std::env::var("FROGLIPS_TEST_MLX_MODEL"),
        ) else {
            return;
        };
        let hub = PathBuf::from(hub);
        let kind = check_model(&hub, &model).unwrap();
        let (engine, script) = engine_for(&model, kind.as_deref()).unwrap();
        let python = python_for(&script).unwrap();
        let help = server_help(engine, &python, &script, &hub).await;
        let flags = server_flags(engine, &help, &LaunchOptions::default());
        let own = match engine {
            Engine::Lm => "--prompt-cache-size",
            Engine::Vlm => "--enable-thinking",
        };
        assert!(flags.contains(&own.to_string()), "{help}");
        let (_child, server) = serve(Launch {
            engine,
            python,
            hub,
            model: model.clone(),
            draft: None,
            flags,
        })
        .await;
        let reply = loopback_client()
            .post(format!("{}/v1/chat/completions", server.base_url()))
            .bearer_auth(server.token())
            .header("Origin", "tauri://localhost")
            .json(&serde_json::json!({
                "model": model,
                "max_tokens": 4,
                "messages": [{"role": "user", "content": "hi"}],
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        let body: serde_json::Value = reply.json().await.unwrap();
        assert!(
            body["choices"][0]["message"]["content"].is_string(),
            "{body}"
        );
    }

    #[test]
    fn the_dev_origin_matches_the_dev_server() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["build"]["devUrl"], "http://localhost:1420");
        assert!(app_origins().contains(&"tauri://localhost"));
    }

    #[test]
    fn hmac_matches_published_vectors() {
        assert_eq!(
            hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(
            hmac_sha256_hex(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            ),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn the_server_cage_denies_what_the_shell_cage_denies() {
        let home = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), home.path().join(".ssh")).unwrap();
        let profile = sandbox_profile(home.path());
        let rows = crate::security_manifest::ProtectedRows::for_home(Some(home.path()));
        assert!(!rows.sandbox_deny.is_empty());
        for row in &rows.sandbox_deny {
            let rule = format!("(subpath \"{}\")", row.display());
            assert!(profile.contains(&rule), "missing {rule}");
        }
        // The real folder behind a linked credential store is denied too.
        let real = std::fs::canonicalize(elsewhere.path()).unwrap();
        assert!(profile.contains(&format!("(subpath \"{}\")", real.display())));
        // No other app may be opened or scripted from inside it, nor disks
        // mounted, settings changed or other processes inspected.
        for rule in [
            "(deny appleevent-send)",
            "(deny lsopen)",
            "/usr/bin/osascript",
            crate::agent::shell::MAC_RULES,
            crate::agent::shell::SESSION_RULES,
            crate::agent::shell::PROCESS_RULES,
            &crate::agent::cage_writes::loaded_elsewhere_rules(),
        ] {
            assert!(profile.contains(rule), "missing {rule}");
        }
        let accepted = std::process::Command::new("/usr/bin/sandbox-exec")
            .args(["-p", &profile, "/usr/bin/true"])
            .status()
            .is_ok_and(|s| s.success());
        assert!(accepted || !Path::new("/usr/bin/sandbox-exec").exists());
    }

    #[test]
    fn models_are_checked_before_they_are_started() {
        let hub = tempfile::tempdir().unwrap();
        let hub = hub.path();
        write_model(hub, "org/fine", r#"{"model_type": "llama"}"#, &[]);
        write_model(hub, "org/none", r#"{"model_file": null}"#, &[]);
        write_model(hub, "org/code", r#"{"model_file": "net.py"}"#, &[]);
        write_model(hub, "org/broken", "{", &[]);
        assert!(check_model(hub, "org/fine").is_ok());
        assert!(check_model(hub, "org/none").is_ok());
        let e = check_model(hub, "org/code").unwrap_err().to_string();
        assert!(e.contains("its own Python code"), "{e}");
        for missing in ["org/broken", "org/absent"] {
            let e = check_model(hub, missing).unwrap_err().to_string();
            assert!(e.contains("not fully downloaded"), "{e}");
        }
        for bad in ["../x", "--flag", "/abs/path", "plain"] {
            assert!(check_model(hub, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn oversized_model_settings_are_refused_without_being_read() {
        let hub = tempfile::tempdir().unwrap();
        let hub = hub.path();
        let tok = ("tokenizer.json", "{}");
        write_model(hub, "org/big", "{}", &[tok, ("model.safetensors", "")]);
        let dir = crate::models::hf_snapshot_dir(hub, "org/big").unwrap();
        let grow = |name: &str| {
            let f = std::fs::File::create(dir.join(name)).unwrap();
            f.set_len(crate::util::MODEL_JSON_CAP + 1).unwrap();
        };
        grow("config.json");
        // Present (no download is started for it), but never loaded.
        assert!(looks_complete(hub, "org/big"));
        let e = check_model(hub, "org/big").unwrap_err().to_string();
        assert!(e.contains("config.json larger than"), "{e}");

        write_model(
            hub,
            "org/bigindex",
            "{}",
            &[
                tok,
                ("model-00001-of-00001.safetensors", ""),
                ("model.safetensors.index.json", "{}"),
            ],
        );
        let dir = crate::models::hf_snapshot_dir(hub, "org/bigindex").unwrap();
        let f = std::fs::File::create(dir.join("model.safetensors.index.json")).unwrap();
        f.set_len(crate::util::MODEL_JSON_CAP + 1).unwrap();
        assert!(looks_complete(hub, "org/bigindex"));
        let e = check_model(hub, "org/bigindex").unwrap_err().to_string();
        assert!(
            e.contains("model.safetensors.index.json larger than"),
            "{e}"
        );
    }

    #[test]
    fn partial_downloads_are_recognised() {
        let hub = tempfile::tempdir().unwrap();
        let hub = hub.path();
        let index = r#"{"weight_map": {"a": "model-00001-of-00002.safetensors",
                                       "b": "model-00002-of-00002.safetensors"}}"#;
        let one = ("model-00001-of-00002.safetensors", "");
        let two = ("model-00002-of-00002.safetensors", "");
        let tok = ("tokenizer.json", "{}");
        let idx = ("model.safetensors.index.json", index);
        let cases: [(&[(&str, &str)], bool); 8] = [
            (&[tok, ("model.safetensors", "")], true),
            (&[tok, idx, one, two], true),
            (&[tok, one, two], true),
            // A leftover index next to a single merged file is fine.
            (&[tok, idx, ("model.safetensors", "")], true),
            (&[tok, idx, one], false),
            (&[tok, one], false),
            (&[tok], false),
            (&[("model.safetensors", "")], false),
        ];
        for (i, (files, complete)) in cases.iter().enumerate() {
            let repo = format!("org/m{i}");
            write_model(hub, &repo, "{}", files);
            assert_eq!(looks_complete(hub, &repo), *complete, "case {i}");
        }
        assert!(!looks_complete(hub, "org/absent"));
    }

    #[test]
    fn interpreter_is_read_from_every_script_form() {
        let of = |head: &str| interpreter_in(head).map(|p| p.to_string_lossy().into_owned());
        assert_eq!(
            of("#!/Users/me/.venvs/mlx/bin/python\nimport sys\n").as_deref(),
            Some("/Users/me/.venvs/mlx/bin/python")
        );
        assert_eq!(
            of("#!/usr/bin/python3 -sE\n").as_deref(),
            Some("/usr/bin/python3")
        );
        assert_eq!(
            of("#!/usr/bin/env -S python3 -E\n").as_deref(),
            Some("python3")
        );
        assert_eq!(
            of("#!/bin/sh\n'''exec' \"/My Disk/venv/bin/python3\" \"$0\" \"$@\"\n' '''\n")
                .as_deref(),
            Some("/My Disk/venv/bin/python3")
        );
        assert_eq!(
            of("#!/bin/sh\n'''exec' /long/venv/bin/python3 \"$0\" \"$@\"\n' '''\n").as_deref(),
            Some("/long/venv/bin/python3")
        );
        assert_eq!(of("import sys\n"), None);
    }

    #[test]
    fn only_flags_the_server_knows_are_passed() {
        let options = LaunchOptions {
            draft_model: Some("org/small".into()),
            max_tokens: Some(4096),
        };
        assert!(server_flags(Engine::Lm, "", &options).is_empty());
        assert!(server_flags(Engine::Vlm, "", &options).is_empty());
        let help = "--draft-model X --max-tokens N --enable-thinking";
        assert_eq!(
            server_flags(Engine::Lm, help, &options),
            ["--draft-model", "org/small", "--max-tokens", "4096"]
        );
        // The draft model of the settings is one for mlx-lm.
        assert_eq!(
            server_flags(Engine::Vlm, help, &options),
            ["--max-tokens", "4096", "--enable-thinking"]
        );
        // Each reads prompts in the steps it is fastest with.
        for (engine, step) in [(Engine::Lm, "4096"), (Engine::Vlm, "2048")] {
            assert_eq!(
                server_flags(engine, "--prefill-step-size N", &LaunchOptions::default()),
                ["--prefill-step-size", step]
            );
        }
    }

    #[tokio::test]
    async fn long_lines_are_cut_and_the_next_line_survives() {
        let mut input = vec![b'x'; LINE_CAP + 10_000];
        input.extend_from_slice(b"\nnext\nlast");
        let mut lines = Vec::new();
        for_each_line(input.as_slice(), |l| {
            lines.push(l);
            true
        })
        .await;
        assert_eq!(lines.len(), 3);
        assert!(lines[0].ends_with("[line truncated]"));
        assert!(lines[0].len() < LINE_CAP + 100);
        assert_eq!(lines[1..], ["next", "last"]);
    }
}
