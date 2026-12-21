//! Programs the app itself starts outside the agent sandbox (Ollama, the MLX
//! server, the Hugging Face CLI, llmpm, editors), found by absolute path.
//!
//! An agent child can write to most of home, so a folder on `PATH` it can
//! write to is no place to look for a program the app later runs with its own
//! rights. A program counts only where nothing in the sandbox can put or
//! change it: in a folder this user cannot write to, or at a path the security
//! manifest write-protects (and so the sandbox write-denies).

use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// Searched first, in this order.
const SYSTEM_DIRS: &[&str] = &[
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
];

/// Home folders the app installs into, then `PATH`. Write-protected in the
/// manifest, so the sandbox cannot plant a program there.
const HOME_DIRS: &[&str] = &[".venvs/mlx/bin", ".local/bin", ".cargo/bin"];

/// The programs the app starts outside the sandbox, with the launchers local
/// MCP servers are usually started by. The folders each one loads code from
/// are write-protected wherever it is installed ([`runtime_folders`]).
pub const APP_PROGRAMS: &[&str] = &[
    "ollama",
    "mlx_lm.server",
    "hf",
    "huggingface-cli",
    "llmpm",
    "code",
    "cursor",
    "node",
    "npx",
    "uv",
    "uvx",
    "bun",
    "bunx",
    "deno",
    "docker",
];

/// Programs the user chose by path in the app's environment (`LLMPM_BIN`).
/// They are protected like [`APP_PROGRAMS`].
pub fn chosen_programs() -> Vec<PathBuf> {
    ["LLMPM_BIN"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .collect()
}

/// Where [`find`] looks, in order.
fn search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    SYSTEM_DIRS
        .iter()
        .map(PathBuf::from)
        .chain(
            home.iter()
                .flat_map(|h| HOME_DIRS.iter().map(move |d| h.join(d))),
        )
        .chain(path_dirs)
        .filter(|d| d.is_absolute())
        .collect()
}

/// What a lookup of a program name found.
pub enum Found {
    Trusted(PathBuf),
    /// Only a copy that the sandbox could change, or whose code it could.
    Untrusted(PathBuf),
    Missing,
}

/// Look `name` up in the folders of [`find`].
pub fn locate(name: &str) -> Found {
    if name.is_empty() || name.contains('/') {
        return Found::Missing;
    }
    let home = dirs::home_dir();
    let mut untrusted = None;
    for p in search_dirs(home.as_deref())
        .into_iter()
        .map(|d| d.join(name))
    {
        if trusted(&p) {
            return Found::Trusted(p);
        }
        if untrusted.is_none() && p.is_file() {
            untrusted = Some(p);
        }
    }
    untrusted.map_or(Found::Missing, Found::Untrusted)
}

/// The program `name` at a path that passes [`trusted`], or None.
pub fn find(name: &str) -> Option<PathBuf> {
    match locate(name) {
        Found::Trusted(p) => Some(p),
        _ => None,
    }
}

/// Why `name` cannot be run, for an error message. `also` is a further path
/// that was tried; `install` says how to install the program where it is
/// trusted.
pub fn not_found_message(name: &str, also: Option<&Path>, install: &str) -> String {
    let untrusted = also
        .filter(|p| p.is_file() && !trusted(p))
        .map(Path::to_path_buf)
        .or_else(|| match locate(name) {
            Found::Untrusted(p) => Some(p),
            _ => None,
        });
    match untrusted {
        Some(p) => format!(
            "{name} was found at {}, but it or the code it loads is in a folder the agent \
             sandbox can change, so Froglips does not run it. {install}",
            p.display()
        ),
        None => format!(
            "{name} was not found in /opt/homebrew/bin, /usr/local/bin, ~/.local/bin or the \
             other folders Froglips trusts. {install}"
        ),
    }
}

/// An executable file, owned by root or this user and writable by no one else,
/// that the agent sandbox cannot replace: the path, the file it leads to and
/// every folder it loads code from ([`code_folders`]) are in a folder this
/// user cannot write, or are write-protected.
pub fn trusted(p: &Path) -> bool {
    let rows = crate::security_manifest::protected_rows();
    trusted_in(p, dirs::home_dir().as_deref(), &rows)
}

fn trusted_in(
    p: &Path,
    home: Option<&Path>,
    rows: &crate::security_manifest::ProtectedRows,
) -> bool {
    if !p.is_absolute() {
        return false;
    }
    let Ok(meta) = std::fs::metadata(p) else {
        return false;
    };
    // SAFETY: getuid has no preconditions.
    let me = unsafe { libc::getuid() };
    let mode = meta.permissions().mode();
    if !meta.is_file() || mode & 0o111 == 0 || mode & 0o022 != 0 {
        return false;
    }
    if meta.uid() != 0 && meta.uid() != me {
        return false;
    }
    let Ok(real) = std::fs::canonicalize(p) else {
        return false;
    };
    let guarded = |x: &Path| rows.blocks_write(x) || x.parent().is_some_and(|d| !writable_by_me(d));
    let fixed = |dir: &Path| {
        rows.blocks_write(dir)
            || match std::fs::symlink_metadata(dir) {
                Ok(m) => m.uid() == 0 && !writable_by_me(dir),
                Err(_) => dir.parent().is_some_and(|d| !writable_by_me(d)),
            }
    };
    guarded(p) && guarded(&real) && code_folders(p, home).iter().all(|d| fixed(d))
}

/// Folders whose files the program at `p` loads as code when it runs: its
/// Homebrew keg with the kegs it depends on, the app bundle it is part of,
/// and for a script the same for its interpreter, with the interpreter's
/// virtual environment or install folder (stdlib and site-packages), and
/// the user's own Python packages for a Python outside an environment.
pub fn code_folders(p: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    collect_code_folders(p, home, &mut out, 0, false);
    // Python also imports from the folders its site-packages folders name.
    let mut start = 0;
    for _ in 0..3 {
        let extras: Vec<PathBuf> = out[start..]
            .iter()
            .flat_map(|dir| site_packages_in(dir))
            .flat_map(|site| site_extensions(&site))
            .collect();
        start = out.len();
        for extra in extras {
            if !out.contains(&extra) {
                out.push(extra);
            }
        }
        if start == out.len() {
            break;
        }
    }
    out
}

/// The site-packages folders in `dir`: `dir` itself, `dir/site-packages`
/// (a Homebrew `lib/pythonX.Y`) and `dir/lib/python*/site-packages` (an
/// environment or an install folder).
fn site_packages_in(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if dir.file_name().is_some_and(|n| n == "site-packages") {
        out.push(dir.to_path_buf());
    }
    out.push(dir.join("site-packages"));
    if let Ok(rd) = std::fs::read_dir(dir.join("lib")) {
        for e in rd.flatten().take(64) {
            if e.file_name().to_string_lossy().starts_with("python") {
                out.push(e.path().join("site-packages"));
            }
        }
    }
    out.retain(|d| d.is_dir());
    out
}

/// Folders a site-packages folder adds to what Python imports, outside it:
/// `.pth` path lines and the absolute paths a `.pth` import line names
/// (`site.addsitedir('…')`), the source folders of setuptools editable
/// installs, and where entries that are links lead.
fn site_extensions(site: &Path) -> Vec<PathBuf> {
    use std::io::Read;
    let Ok(site) = std::fs::canonicalize(site) else {
        return Vec::new();
    };
    let read_text = |p: &Path| -> Option<String> {
        let real = std::fs::canonicalize(p).ok()?;
        let mut text = String::new();
        std::fs::File::open(real)
            .ok()?
            .take(1 << 20)
            .read_to_string(&mut text)
            .ok()?;
        Some(text)
    };
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&site) else {
        return out;
    };
    for e in rd.flatten().take(4096) {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if e.file_type().is_ok_and(|t| t.is_symlink()) {
            let real = std::fs::canonicalize(&path)
                .unwrap_or_else(|_| crate::security_manifest::link_chain(&path).0);
            out.push(real);
            continue;
        }
        if !name.ends_with(".pth") {
            continue;
        }
        let Some(text) = read_text(&path) else {
            continue;
        };
        for line in text.lines() {
            let line = line.trim_end();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if line.starts_with("import ") || line.starts_with("import\t") {
                out.extend(quoted_absolute_paths(line));
                for module in imported_modules(line) {
                    if module.starts_with("__editable__") {
                        if let Some(code) = read_text(&site.join(format!("{module}.py"))) {
                            out.extend(quoted_absolute_paths(&code));
                        }
                    }
                }
                continue;
            }
            out.push(lexical(&site.join(line)));
        }
    }
    out.retain(|d| !d.starts_with(&site));
    out
}

/// Module names a `.pth` import line imports (`import a, b; …`).
fn imported_modules(line: &str) -> Vec<&str> {
    line.split(';')
        .filter_map(|stmt| stmt.trim().strip_prefix("import"))
        .flat_map(|names| names.split(','))
        .map(|n| n.split_whitespace().next().unwrap_or(""))
        .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .collect()
}

/// Every quoted string in `text` that is an absolute path.
fn quoted_absolute_paths(text: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find(['\'', '"']) {
        let quote = rest.as_bytes()[i] as char;
        let after = &rest[i + 1..];
        let Some(j) = after.find(quote) else {
            break;
        };
        let s = &after[..j];
        if s.starts_with('/') && !s.contains('\n') {
            out.push(lexical(Path::new(s)));
        }
        rest = &after[j + 1..];
    }
    out
}

/// `p` with `.` and `..` resolved by name, as Python's `abspath` does.
fn lexical(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// `isolated`: `p` is the Python a virtual environment was made from, which
/// does not load the user's own packages there.
fn collect_code_folders(
    p: &Path,
    home: Option<&Path>,
    out: &mut Vec<PathBuf>,
    depth: usize,
    isolated: bool,
) {
    if depth > 4 {
        return;
    }
    let Ok(real) = std::fs::canonicalize(p) else {
        // A missing file on the way (a dangling interpreter link) is kept, so
        // nothing can be put there later.
        let (would_be, _) = crate::security_manifest::link_chain(p);
        if !out.contains(&would_be) {
            out.push(would_be);
        }
        return;
    };
    let mut push = |d: PathBuf| {
        if !out.contains(&d) {
            out.push(d);
        }
    };
    if let Some((prefix, formula, keg)) = keg_of(&real) {
        for f in std::iter::once(formula).chain(runtime_dependencies(&keg)) {
            if let Some(v) = f.strip_prefix("python@") {
                push(prefix.join("lib").join(format!("python{v}")));
            }
            push(prefix.join("Cellar").join(&f));
            push(prefix.join("opt").join(&f));
        }
    }
    if let Some(app) = real
        .ancestors()
        .find(|a| a.extension().is_some_and(|e| e == "app"))
    {
        push(app.to_path_buf());
    }
    // A Node package: the code it requires lives in the package folder.
    if let Some(pkg) = node_package_of(&real) {
        push(pkg);
    }
    // A virtual environment: `<env>/bin/<program>` next to `<env>/pyvenv.cfg`.
    let mut in_env = false;
    let mut bases = Vec::new();
    for q in [p, real.as_path()] {
        let Some(env) = q.parent().and_then(Path::parent) else {
            continue;
        };
        let cfg = env.join("pyvenv.cfg");
        if !cfg.is_file() {
            continue;
        }
        in_env = true;
        push(env.to_path_buf());
        bases.extend(venv_base_python(&cfg, q));
        // The environment's own `python` links to the base interpreter.
        if !real.starts_with(env) {
            bases.push(real.clone());
        }
    }
    // A Python outside an environment: its install folder, and user packages.
    let is_python = real
        .file_name()
        .is_some_and(|n| n.to_string_lossy().starts_with("python"));
    if is_python && !in_env {
        if let Some(root) = real
            .parent()
            .filter(|b| b.file_name().is_some_and(|n| n == "bin"))
            .and_then(Path::parent)
            .filter(|r| r.parent().is_some())
        {
            push(root.to_path_buf());
        }
        if let Some(h) = home.filter(|_| !isolated) {
            push(h.join("Library/Python"));
        }
    }
    for base in bases {
        collect_code_folders(&base, home, out, depth + 1, true);
    }
    if let Some(interpreter) = script_interpreter(&real, home) {
        collect_code_folders(&interpreter, home, out, depth + 1, isolated);
    }
}

/// `(prefix, formula, keg)` for a file inside a Homebrew keg
/// `<prefix>/Cellar/<formula>/<version>/…`.
fn keg_of(real: &Path) -> Option<(PathBuf, String, PathBuf)> {
    let parts: Vec<_> = real.components().collect();
    let i = parts.iter().position(|c| c.as_os_str() == "Cellar")?;
    let formula = parts.get(i + 1)?.as_os_str().to_str()?.to_string();
    parts.get(i + 2)?;
    let prefix: PathBuf = parts[..i].iter().collect();
    let keg: PathBuf = parts[..i + 3].iter().collect();
    Some((prefix, formula, keg))
}

/// The package folder (`…/node_modules/<name>` or `…/node_modules/@scope/name`)
/// holding `real`, outermost first.
fn node_package_of(real: &Path) -> Option<PathBuf> {
    let parts: Vec<_> = real.components().collect();
    let i = parts.iter().position(|c| c.as_os_str() == "node_modules")?;
    let name = parts.get(i + 1)?.as_os_str().to_str()?;
    let end = if name.starts_with('@') { i + 3 } else { i + 2 };
    (end < parts.len()).then(|| parts[..end].iter().collect())
}

/// The formulas a keg's install receipt lists as needed at run time.
fn runtime_dependencies(keg: &Path) -> Vec<String> {
    let Ok(bytes) = crate::agent::safe_io::read(&keg.join("INSTALL_RECEIPT.json"), 1 << 20) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Vec::new();
    };
    v["runtime_dependencies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| d["full_name"].as_str())
        // A formula from a tap is named `owner/tap/name`; its keg is `name`.
        .filter_map(|n| n.rsplit('/').next())
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .map(str::to_string)
        .collect()
}

/// The Python a virtual environment was made from (`home` in its
/// `pyvenv.cfg`), under the name `program` has, else `python3`.
fn venv_base_python(cfg: &Path, program: &Path) -> Option<PathBuf> {
    let cfg = std::fs::canonicalize(cfg).ok()?;
    let text = String::from_utf8(crate::agent::safe_io::read(&cfg, 64 * 1024).ok()?).ok()?;
    let home = text.lines().find_map(|l| {
        let (k, v) = l.split_once('=')?;
        (k.trim() == "home").then(|| PathBuf::from(v.trim()))
    })?;
    let own = program
        .file_name()
        .filter(|n| n.to_string_lossy().starts_with("python"))
        .map(PathBuf::from);
    own.into_iter()
        .chain([PathBuf::from("python3"), PathBuf::from("python")])
        .map(|n| home.join(n))
        .find(|b| b.is_file())
}

/// The interpreter a script names on its first line, found the way the
/// kernel or `env` would find it.
fn script_interpreter(real: &Path, home: Option<&Path>) -> Option<PathBuf> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(real)
        .ok()?
        .take(4096)
        .read_to_end(&mut head)
        .ok()?;
    if !head.starts_with(b"#!") {
        return None;
    }
    let named = interpreter_in(&String::from_utf8_lossy(&head))?;
    if named.is_absolute() {
        return Some(named);
    }
    let name = named.to_str()?;
    search_dirs(home)
        .into_iter()
        .map(|d| d.join(name))
        .find(|c| c.is_file())
}

/// Parse the interpreter out of a script head: a plain `#!/path/python`, an
/// `env` line, or the `sh` form pip writes when the path is long or has spaces.
pub fn interpreter_in(head: &str) -> Option<PathBuf> {
    let mut lines = head.lines();
    let first = lines.next()?.strip_prefix("#!")?.trim();
    if first.starts_with("/bin/sh") {
        let exec = lines.next()?.trim().strip_prefix("'''exec'")?.trim_start();
        let path = match exec.strip_prefix('"') {
            Some(rest) => rest.split('"').next()?,
            None => exec.split_whitespace().next()?,
        };
        return Some(PathBuf::from(path));
    }
    let mut words = first.split_whitespace();
    let program = words.next()?;
    if program.ends_with("/env") {
        return words
            .find(|w| !w.starts_with('-') && !w.contains('='))
            .map(PathBuf::from);
    }
    Some(PathBuf::from(program))
}

/// Every path the programs in [`APP_PROGRAMS`] and [`chosen_programs`] are
/// run from or load code from, wherever one is installed in the system and
/// app folders [`find`] searches first (and llmpm's own environment), when
/// this user can change it. Their names in writable system folders are kept
/// even when missing. All are write-protected like the manifest's rows, so a
/// sandboxed child cannot change code the app later runs outside the sandbox.
/// A copy found only through `PATH` (a project's own environment) is left
/// writable, and so is not trusted; so is one that loads code from home
/// itself or a folder above it, which cannot be protected.
pub fn runtime_folders(home: Option<&Path>) -> Vec<PathBuf> {
    runtime_folders_with(home, &chosen_programs())
}

fn runtime_folders_with(home: Option<&Path>, chosen: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = SYSTEM_DIRS.iter().map(PathBuf::from).collect();
    if let Some(h) = home {
        dirs.extend(HOME_DIRS.iter().map(|d| h.join(d)));
        dirs.push(h.join(".llmpm/venv/bin"));
    }
    let changeable =
        |f: &Path| writable_by_me(f) || f.parent().is_none_or(|d| !d.exists() || writable_by_me(d));
    let mut out: Vec<PathBuf> = Vec::new();
    let add = |f: PathBuf, out: &mut Vec<PathBuf>| {
        let too_wide = f.parent().is_none() || home.is_some_and(|h| h.starts_with(&f));
        if !too_wide && changeable(&f) && !out.contains(&f) {
            out.push(f);
        }
    };
    let candidates = APP_PROGRAMS
        .iter()
        .flat_map(|name| dirs.iter().map(move |d| d.join(name)))
        .chain(chosen.iter().cloned());
    for p in candidates {
        let in_system_dir = SYSTEM_DIRS.iter().any(|d| p.parent() == Some(Path::new(d)));
        if in_system_dir || chosen.contains(&p) {
            add(p.clone(), &mut out);
        }
        if !p.is_file() {
            continue;
        }
        for f in code_folders(&p, home) {
            add(f, &mut out);
        }
    }
    out
}

fn writable_by_me(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return true;
    };
    // SAFETY: a valid NUL-terminated path.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exe(path: &Path, mode: u32) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    fn script(path: &Path, interpreter: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, format!("#!{}\nimport x\n", interpreter.display())).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn link(target: &Path, at: &Path) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    /// A Homebrew prefix with a Python keg and a Python CLI keg built on it.
    fn brew(prefix: &Path) -> PathBuf {
        let py = prefix.join("Cellar/python@3.99/3.99.1/bin/python3.99");
        exe(&py, 0o755);
        link(
            &prefix.join("Cellar/python@3.99/3.99.1"),
            &prefix.join("opt/python@3.99"),
        );
        let keg = prefix.join("Cellar/hf/1.0");
        link(
            &prefix.join("opt/python@3.99/bin/python3.99"),
            &keg.join("libexec/bin/python"),
        );
        std::fs::write(
            keg.join("libexec/pyvenv.cfg"),
            format!("home = {}\n", prefix.join("opt/python@3.99/bin").display()),
        )
        .unwrap();
        std::fs::write(
            keg.join("INSTALL_RECEIPT.json"),
            r#"{"runtime_dependencies":[{"full_name":"python@3.99"},{"full_name":"openssl@3"}]}"#,
        )
        .unwrap();
        let hf = keg.join("bin/hf");
        script(&hf, &keg.join("libexec/bin/python"));
        link(&hf, &prefix.join("bin/hf"));
        prefix.join("bin/hf")
    }

    #[test]
    fn a_homebrew_python_cli_loads_code_from_its_interpreter_kegs() {
        let t = tempfile::tempdir().unwrap();
        let prefix = std::fs::canonicalize(t.path()).unwrap();
        let hf = brew(&prefix);
        let found = code_folders(&hf, None);
        for want in [
            "Cellar/hf",
            "opt/hf",
            "Cellar/hf/1.0/libexec",
            "Cellar/python@3.99",
            "opt/python@3.99",
            "lib/python3.99",
            "Cellar/openssl@3",
            "opt/openssl@3",
        ] {
            assert!(found.contains(&prefix.join(want)), "{want}: {found:?}");
        }
        // Writable and not write-protected: not trusted.
        let rows = crate::security_manifest::ProtectedRows::for_home(None);
        assert!(!trusted_in(&hf, None, &rows));
    }

    #[test]
    fn app_programs_in_home_have_their_whole_code_chain_protected() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        // A Python outside any environment, and the app's MLX environment on it.
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let env = home.join(".venvs/mlx");
        link(&base, &env.join("bin/python3"));
        std::fs::write(
            env.join("pyvenv.cfg"),
            format!("home = {}\n", base.parent().unwrap().display()),
        )
        .unwrap();
        script(&env.join("bin/hf"), &env.join("bin/python3"));
        // A pipx install linked from ~/.local/bin.
        let pipx = home.join(".local/pipx/venvs/llmpm");
        link(&base, &pipx.join("bin/python3"));
        std::fs::write(
            pipx.join("pyvenv.cfg"),
            format!("home = {}\n", base.parent().unwrap().display()),
        )
        .unwrap();
        script(&pipx.join("bin/llmpm"), &pipx.join("bin/python3"));
        link(&pipx.join("bin/llmpm"), &home.join(".local/bin/llmpm"));
        // A uv tool install on a Python uv keeps in home.
        let uv_python = home.join(".local/share/uv/python/cpython-3.99/bin/python3.99");
        exe(&uv_python, 0o755);
        let uv_tool = home.join(".local/share/uv/tools/huggingface-hub");
        let uv_hf = venv(&uv_tool, &uv_python);
        link(&uv_hf, &home.join(".local/bin/huggingface-cli"));

        let rows = crate::security_manifest::ProtectedRows::for_home(Some(&home));
        for p in [
            root.join("pythons/3.99/lib/python3.99/sitecustomize.py"),
            root.join("pythons/3.99/bin/python3.99"),
            env.join("lib/python3.99/site-packages/x.pth"),
            pipx.join("lib/python3.99/site-packages/llmpm/__init__.py"),
            uv_tool.join("lib/python3.99/site-packages/x.pth"),
            home.join(".local/share/uv/python/cpython-3.99/lib/python3.99/os.py"),
        ] {
            assert!(rows.blocks_write(&p), "{p:?}");
        }
        // Other tools and Pythons uv keeps stay writable.
        assert!(!rows.blocks_write(&home.join(".local/share/uv/tools/ruff/x.pth")));
        // The environment's base Python does not read the user's own packages.
        assert!(!rows.blocks_write(&home.join("Library/Python/3.99/lib/x.py")));
        for p in [
            env.join("bin/hf"),
            home.join(".local/bin/llmpm"),
            home.join(".local/bin/huggingface-cli"),
        ] {
            assert!(trusted_in(&p, Some(&home), &rows), "{p:?}");
        }
        // The same programs anywhere else are not trusted: their code is not protected.
        let other = root.join("elsewhere/bin/hf");
        script(&other, &env.join("bin/python3"));
        assert!(!trusted_in(&other, Some(&home), &rows));
        // A Python outside an environment also loads the user's packages.
        let loose = home.join(".local/bin/hf");
        script(&loose, &base);
        assert!(code_folders(&loose, Some(&home)).contains(&home.join("Library/Python")));
    }

    /// An environment at `env` made from the Python `base`, with `hf` in it.
    fn venv(env: &Path, base: &Path) -> PathBuf {
        link(base, &env.join("bin/python3"));
        std::fs::write(
            env.join("pyvenv.cfg"),
            format!("home = {}\n", base.parent().unwrap().display()),
        )
        .unwrap();
        std::fs::create_dir_all(env.join("lib/python3.99/site-packages")).unwrap();
        script(&env.join("bin/hf"), &env.join("bin/python3"));
        env.join("bin/hf")
    }

    #[test]
    fn folders_named_by_site_packages_are_protected_with_the_program() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let env = home.join(".venvs/mlx");
        let hf = venv(&env, &base);
        let site = env.join("lib/python3.99/site-packages");
        for d in [
            "deps/site-packages",
            "proj/src/pkg",
            "linked-pkg",
            "src-tree",
        ] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let w = |name: &str, text: String| std::fs::write(site.join(name), text).unwrap();
        w(
            "a.pth",
            format!(
                "# a comment\n{}\n../../../../../../src-tree\n",
                root.join("later").display()
            ),
        );
        w(
            "homebrew_deps.pth",
            format!(
                "import site; site.addsitedir('{}')\n",
                root.join("deps/site-packages").display()
            ),
        );
        std::fs::write(
            root.join("deps/site-packages/more.pth"),
            format!("{}\n", root.join("deeper").display()),
        )
        .unwrap();
        w(
            "__editable__.pkg-1.0.pth",
            "import __editable___pkg_1_0_finder; __editable___pkg_1_0_finder.install()\n".into(),
        );
        w(
            "__editable___pkg_1_0_finder.py",
            format!(
                "MAPPING = {{'pkg': '{}'}}\n",
                root.join("proj/src/pkg").display()
            ),
        );
        std::os::unix::fs::symlink(root.join("linked-pkg"), site.join("linked")).unwrap();

        let found = code_folders(&hf, Some(&home));
        let rows = rows_for(&home);
        for d in [
            "later",
            "src-tree",
            "deps/site-packages",
            "deeper",
            "proj/src/pkg",
            "linked-pkg",
        ] {
            assert!(found.contains(&root.join(d)), "{d}: {found:?}");
            assert!(
                rows.blocks_write(&root.join(d).join("sitecustomize.py")),
                "{d}"
            );
        }
        assert!(trusted_in(&hf, Some(&home), &rows));
        // Other folders next to them stay writable.
        assert!(!rows.blocks_write(&root.join("proj/README.md")));

        // A program that imports from home itself cannot be protected, so it
        // is not trusted.
        w("wide.pth", format!("{}\n", home.display()));
        let rows = rows_for(&home);
        assert!(!rows.blocks_write(&home.join("notes.txt")));
        assert!(!trusted_in(&hf, Some(&home), &rows));
    }

    /// The protected rows for `home`, with the app programs found there.
    fn rows_for(home: &Path) -> crate::security_manifest::ProtectedRows {
        crate::security_manifest::ProtectedRows::for_home(Some(home))
    }

    #[test]
    fn a_missing_interpreter_cannot_be_put_in_place_later() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let hf = venv(&home.join(".venvs/mlx"), &root.join("gone/bin/python3.99"));
        assert!(code_folders(&hf, Some(&home)).contains(&root.join("gone/bin/python3.99")));
        let rows = rows_for(&home);
        assert!(rows.write.contains(&root.join("gone/bin/python3.99")));
        assert!(rows.blocks_write(&root.join("gone/bin/python3.99")));
    }

    #[test]
    fn a_program_chosen_by_path_is_protected_too() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let chosen = venv(&root.join("tools/llmpm-env"), &base);
        let folders = runtime_folders_with(Some(&home), std::slice::from_ref(&chosen));
        for want in [
            chosen.clone(),
            root.join("tools/llmpm-env"),
            root.join("pythons/3.99"),
        ] {
            assert!(folders.contains(&want), "{want:?}: {folders:?}");
        }
        assert!(!runtime_folders_with(Some(&home), &[]).contains(&root.join("tools/llmpm-env")));
    }

    #[test]
    fn app_program_names_in_writable_system_folders_are_protected_even_when_missing() {
        let rows = rows_for(Path::new("/Users/u"));
        for dir in SYSTEM_DIRS.iter().map(Path::new) {
            if !dir.is_dir() || !writable_by_me(dir) {
                continue;
            }
            for name in APP_PROGRAMS {
                assert!(rows.blocks_write(&dir.join(name)), "{dir:?}/{name}");
            }
            assert!(!rows.blocks_write(&dir.join("some-other-tool")));
        }
    }

    #[test]
    fn a_node_script_loads_its_package_folder() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let js = root.join("lib/node_modules/@acme/tool/bin/tool.js");
        script(&js, Path::new("/usr/bin/true"));
        assert!(code_folders(&js, None).contains(&root.join("lib/node_modules/@acme/tool")));
    }

    #[test]
    fn a_program_in_a_folder_the_sandbox_can_write_is_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let planted = dir.path().join("bin/ollama");
        exe(&planted, 0o755);
        assert!(!trusted(&planted));
        // Nor through a link from a folder it cannot write.
        let other = dir.path().join("ro");
        std::fs::create_dir_all(&other).unwrap();
        std::os::unix::fs::symlink(&planted, other.join("ollama")).unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!trusted(&other.join("ollama")));
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn system_programs_are_found_by_absolute_path() {
        let sh = find("sh").unwrap();
        assert!(
            sh.starts_with("/bin") || sh.starts_with("/usr/bin"),
            "{sh:?}"
        );
        assert!(trusted(Path::new("/bin/ls")));
        assert_eq!(find("no-such-program-froglips"), None);
        assert_eq!(find("../bin/sh"), None);
    }

    #[test]
    fn a_program_writable_by_others_is_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x");
        exe(&p, 0o777);
        assert!(!trusted(&p));
    }

    #[test]
    fn the_app_install_folders_are_write_protected() {
        let home = Path::new("/Users/u");
        let rows = crate::security_manifest::ProtectedRows::for_home(Some(home));
        for p in [
            ".local/bin/ollama",
            ".cargo/bin/cargo",
            ".venvs/mlx/bin/hf",
            ".venvs/mlx/lib/python3.12/site-packages/x.pth",
            ".venvs/other/bin/python",
            ".llmpm/venv/bin/llmpm",
        ] {
            assert!(rows.blocks_write(&home.join(p)), "{p}");
        }
        for p in ["/opt/homebrew/bin/ollama", "/usr/local/bin/mlx_lm.server"] {
            assert!(rows.blocks_write(Path::new(p)), "{p}");
        }
        // Ordinary build output stays writable.
        assert!(!rows.blocks_write(&home.join(".cargo/registry/cache/x")));
        assert!(!rows.blocks_write(&home.join(".llmpm/models/x")));
    }
}
