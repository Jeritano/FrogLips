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

#[cfg(test)]
thread_local! {
    /// Stands in for [`SYSTEM_DIRS`] in tests that build their own folders.
    static SYSTEM_FOR_TESTS: std::cell::RefCell<Option<Vec<PathBuf>>> =
        const { std::cell::RefCell::new(None) };
}

/// [`SYSTEM_DIRS`] as paths.
fn system_dirs() -> Vec<PathBuf> {
    #[cfg(test)]
    if let Some(dirs) = SYSTEM_FOR_TESTS.with(|s| s.borrow().clone()) {
        return dirs;
    }
    SYSTEM_DIRS.iter().map(PathBuf::from).collect()
}

/// Home folders the app installs into, then `PATH`. Write-protected in the
/// manifest, so the sandbox cannot plant a program there.
const HOME_DIRS: &[&str] = &[
    ".venvs/mlx/bin",
    ".venvs/mlx-vlm/bin",
    ".local/bin",
    ".cargo/bin",
];

/// The programs the app starts outside the sandbox, with the launchers local
/// MCP servers are usually started by. The folders each one loads code from
/// are write-protected wherever it is installed ([`runtime_folders`]).
pub const APP_PROGRAMS: &[&str] = &[
    "ollama",
    "mlx_lm.server",
    "mlx_vlm.server",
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

/// Environment for every program the app starts outside the agent sandbox:
/// OpenSSL reads no configuration file and loads no provider module, so no
/// file the sandbox can change is loaded as code through it.
pub const LIBRARY_CONFIG_ENV: &[(&str, &str)] = &[
    ("OPENSSL_CONF", "/dev/null"),
    ("OPENSSL_MODULES", "/var/empty"),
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

/// The app's own install locations for `name`, tried before the search
/// folders: the MLX environment for its server and the Hugging Face CLI,
/// `chosen` (`LLMPM_BIN`) and llmpm's own environment for llmpm.
fn own_copies(name: &str, home: Option<&Path>, chosen: &[PathBuf]) -> Vec<PathBuf> {
    let own = |rel: &str| home.map(|h| h.join(rel));
    match name {
        "mlx_lm.server" | "hf" | "huggingface-cli" => {
            own(&format!(".venvs/mlx/bin/{name}")).into_iter().collect()
        }
        "mlx_vlm.server" => own(".venvs/mlx-vlm/bin/mlx_vlm.server")
            .into_iter()
            .collect(),
        "llmpm" => chosen
            .iter()
            .cloned()
            .chain(own(".llmpm/venv/bin/llmpm"))
            .collect(),
        _ => Vec::new(),
    }
}

/// Where [`find`] looks for `name`, in order: [`own_copies`], then
/// [`search_dirs`].
fn lookup_order(name: &str, home: Option<&Path>, chosen: &[PathBuf]) -> Vec<PathBuf> {
    own_copies(name, home, chosen)
        .into_iter()
        .chain(search_dirs(home).into_iter().map(|d| d.join(name)))
        .collect()
}

/// Where [`find`] looks, in order.
fn search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    system_dirs()
        .into_iter()
        .chain(
            home.iter()
                .flat_map(|h| HOME_DIRS.iter().map(move |d| h.join(d))),
        )
        .chain(path_dirs)
        .filter(|d| d.is_absolute())
        .collect()
}

/// `PATH` for a program the app starts outside the sandbox: the folders in
/// the order [`find`] searches them, so a name that program runs (such as the
/// interpreter of an `env` line) leads to the copy [`trusted`] judged.
pub fn search_path() -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for d in search_dirs(dirs::home_dir().as_deref()) {
        let joinable = !d.as_os_str().as_encoded_bytes().contains(&b':');
        if joinable && !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

/// What a lookup of a program name found.
pub enum Found {
    Trusted(PathBuf),
    /// Only a copy that the sandbox could change, or whose code it could.
    Untrusted(PathBuf),
    Missing,
}

/// Look `name` up in the order of [`lookup_order`].
pub fn locate(name: &str) -> Found {
    if name.is_empty() || name.contains('/') {
        return Found::Missing;
    }
    let home = dirs::home_dir();
    let mut untrusted = None;
    for p in lookup_order(name, home.as_deref(), &chosen_programs()) {
        if trusted(&p) {
            return Found::Trusted(p);
        }
        if untrusted.is_none() && p.is_file() {
            untrusted = Some(p);
        }
    }
    untrusted.map_or(Found::Missing, Found::Untrusted)
}

/// The program `name` at the first path of [`lookup_order`] that passes
/// [`trusted`], or None.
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
    let home = dirs::home_dir();
    let work_folder = untrusted.as_deref().and_then(|p| {
        code_folders(p, home.as_deref())
            .into_iter()
            .find(|d| unlockable(d, home.as_deref()))
    });
    match (untrusted, work_folder) {
        (Some(p), Some(dir)) => format!(
            "{name} was found at {}, but it loads code from {}, a project or user folder \
             the agent works in and may change, so Froglips does not run it. Install it \
             from a package (not an editable install) into its own environment or with \
             Homebrew. {install}",
            p.display(),
            dir.display()
        ),
        (Some(p), None) => format!(
            "{name} was found at {}, but it or the code it loads is in a folder the agent \
             sandbox can change, so Froglips does not run it. {install}",
            p.display()
        ),
        (None, _) => format!(
            "{name} was not found in /opt/homebrew/bin, /usr/local/bin, ~/.local/bin or the \
             other folders Froglips trusts. {install}"
        ),
    }
}

/// An executable file, owned by root or this user and writable by no one else,
/// that the agent sandbox cannot replace: the path, the file it leads to and
/// every folder it loads code from ([`code_folders`]) are in a folder this
/// user cannot write, or are write-denied in the sandbox itself (what only the
/// file tools refuse, such as `.git` folders and credential names, does not
/// count).
pub fn trusted(p: &Path) -> bool {
    let rows = crate::security_manifest::protected_rows();
    trusted_in(p, dirs::home_dir().as_deref(), &rows)
}

fn trusted_in(
    p: &Path,
    home: Option<&Path>,
    rows: &crate::security_manifest::ProtectedRows,
) -> bool {
    if !runnable_file(p) {
        return false;
    }
    let Ok(real) = std::fs::canonicalize(p) else {
        return false;
    };
    let guarded =
        |x: &Path| rows.cage_blocks_write(x) || x.parent().is_some_and(|d| !writable_by_me(d));
    guarded(p) && guarded(&real) && code_folders(p, home).iter().all(|d| fixed_in(d, rows))
}

/// True when nothing in the agent sandbox can change `dir` or what is in it:
/// it is write-protected, or owned by root and not writable by this user (a
/// missing one: the nearest folder above it that exists is not writable by
/// this user), both as spelled and where its links lead. A path with a `..`
/// step is never out of reach: the checks read it by name, the kernel does not.
pub fn out_of_sandbox_reach(dir: &Path) -> bool {
    dir.is_absolute()
        && !has_parent_step(dir)
        && fixed_in(dir, &crate::security_manifest::protected_rows())
}

/// True when `p` has a `..` component.
pub fn has_parent_step(p: &Path) -> bool {
    p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

fn fixed_in(dir: &Path, rows: &crate::security_manifest::ProtectedRows) -> bool {
    let fixed = |d: &Path| {
        rows.cage_blocks_write(d)
            || rows.guards_every_entry_of(d)
            || match std::fs::symlink_metadata(d) {
                Ok(m) => m.uid() == 0 && !writable_by_me(d),
                Err(_) => d
                    .ancestors()
                    .skip(1)
                    .find(|a| std::fs::symlink_metadata(a).is_ok())
                    .is_some_and(|a| !writable_by_me(a)),
            }
    };
    let (real, _) = crate::security_manifest::link_chain(dir);
    fixed(dir) && (real == dir || fixed(&real))
}

/// Variables of a program's environment that name folders it finds programs
/// or loads code from, `:`-separated.
const FOLDER_LIST_VARS: &[&str] = &[
    "PATH",
    "PYTHONHOME",
    "PYTHONUSERBASE",
    "GEM_PATH",
    "GEM_HOME",
    "JULIA_DEPOT_PATH",
    "JULIA_LOAD_PATH",
    "R_LIBS",
    "R_LIBS_USER",
    "R_LIBS_SITE",
];

/// The `:`-separated lists of folders an interpreter loads modules from
/// before its own. The shells' startup files are read for these too.
pub(crate) const CODE_FOLDER_VARS: &[&str] =
    &["NODE_PATH", "PYTHONPATH", "RUBYLIB", "PERL5LIB", "PERLLIB"];

/// Further `:`-separated lists of files a program loads code or settings
/// that name programs from.
const FILE_LIST_VARS: &[&str] = &["KUBECONFIG", "CLASSPATH"];

/// Variables whose value names one file a shell, interpreter, library or
/// tool reads when it starts, as code or as settings that name programs to
/// run. The shells' startup files are read for these too.
pub(crate) const START_FILE_VARS: &[&str] = &[
    "BASH_ENV",
    "ENV",
    "PYTHONSTARTUP",
    "INPUTRC",
    "OPENSSL_CONF",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG",
    "AWS_CONFIG_FILE",
    "GOENV",
    "UV_CONFIG_FILE",
    "PIP_CONFIG_FILE",
    "WGETRC",
    "GEMRC",
    "BUNDLE_USER_CONFIG",
    "CONDARC",
    "R_PROFILE_USER",
    "R_ENVIRON_USER",
];

/// Further variables whose value names a file or folder a shell,
/// interpreter, library or launcher loads code from, or reads settings from
/// that name programs to run: git's and the launchers' folders, tool and
/// cache folders.
const STARTUP_FILE_VARS: &[&str] = &[
    "PYTHONPYCACHEPREFIX",
    "OPENSSL_MODULES",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "DOCKER_CONFIG",
    "CLOUDSDK_CONFIG",
    "UV_TOOL_DIR",
    "UV_TOOL_BIN_DIR",
    "UV_CACHE_DIR",
    "UV_PYTHON_INSTALL_DIR",
    "UV_PYTHON_BIN_DIR",
    "BUN_INSTALL_CACHE_DIR",
    "BUN_INSTALL_GLOBAL_DIR",
    "BUN_INSTALL_BIN",
    "BUN_TMPDIR",
    "DENO_DIR",
    "CURL_HOME",
    "BUNDLE_USER_HOME",
    "BUNDLE_GEMFILE",
    "BUNDLE_PATH",
    "BUNDLE_APP_CONFIG",
    "CONDA_PREFIX",
    "VIRTUAL_ENV",
    "UV_PROJECT_ENVIRONMENT",
    "PYTHONEXECUTABLE",
    "GIT_DIR",
    "GIT_COMMON_DIR",
];

/// Variables naming a program to run, alone or as the first word of a
/// command line: editors, pagers and git's helpers. The shells' startup files
/// are read for these too.
pub(crate) const PROGRAM_VARS: &[&str] = &[
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_EDITOR",
    "GIT_PAGER",
    "GIT_EXTERNAL_DIFF",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "BROWSER",
    "GIT_PROXY_COMMAND",
    "GIT_SEQUENCE_EDITOR",
];

/// Variables naming a program to build with or an interpreter. The shells'
/// startup files are read for these too.
pub(crate) const BUILD_PROGRAM_VARS: &[&str] = &[
    "RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    "RUSTC",
    "RUSTDOC",
    "CARGO_BUILD_RUSTC",
    "CARGO_BUILD_RUSTC_WRAPPER",
    "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
    "CARGO_BUILD_RUSTDOC",
    "CC",
    "CXX",
    "PYTHON",
    "UV_PYTHON",
];

/// A program variable by pattern: Cargo's per-target runner and linker and
/// its credential providers.
fn is_program_var(key: &str) -> bool {
    PROGRAM_VARS.contains(&key)
        || BUILD_PROGRAM_VARS.contains(&key)
        || (key.starts_with("CARGO_TARGET_")
            && (key.ends_with("_RUNNER") || key.ends_with("_LINKER")))
        || key == "CARGO_HOST_LINKER"
        || (key.starts_with("CARGO_") && key.contains("CREDENTIAL_PROVIDER"))
}

/// Variables that set git configuration directly; any key there can name a
/// program git runs.
fn sets_git_config(key: &str) -> bool {
    key == "GIT_CONFIG_PARAMETERS"
        || key == "GIT_CONFIG_COUNT"
        || key.starts_with("GIT_CONFIG_KEY_")
        || key.starts_with("GIT_CONFIG_VALUE_")
}

/// Package indexes and link folders an installer fetches code from; a
/// `file:` URL or a plain path there names a local folder.
const SOURCE_VARS: &[&str] = &[
    "UV_INDEX_URL",
    "UV_DEFAULT_INDEX",
    "UV_EXTRA_INDEX_URL",
    "UV_INDEX",
    "UV_FIND_LINKS",
    "PIP_INDEX_URL",
    "PIP_EXTRA_INDEX_URL",
    "PIP_FIND_LINKS",
    "GOPROXY",
];

/// Variables holding interpreter or tool options, some of which load code
/// from a path (`--require /x.js`, `-javaagent:/x.jar`, `-toolexec=/x`).
pub(crate) const OPTION_VARS: &[&str] = &[
    "NODE_OPTIONS",
    "RUBYOPT",
    "PERL5OPT",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "_JAVA_OPTIONS",
    "MAVEN_OPTS",
    "GRADLE_OPTS",
    "GOFLAGS",
    "RUSTFLAGS",
    "RUSTDOCFLAGS",
    "CARGO_ENCODED_RUSTFLAGS",
    "CARGO_BUILD_RUSTFLAGS",
];

/// npm's settings by variable, read in any letter case (`npm_config_cache`).
fn npm_setting(key: &str) -> Option<String> {
    let prefix = key.get(..11)?;
    prefix
        .eq_ignore_ascii_case("npm_config_")
        .then(|| key[11..].to_ascii_lowercase().replace('-', "_"))
}

/// Yarn's settings by variable (`YARN_YARN_PATH` runs that file).
fn yarn_setting(key: &str) -> bool {
    key.len() > 5 && key.starts_with("YARN_")
}

/// The local folders a package-source value names: `file:` URLs and, for
/// the find-links variables, plain paths. Err for a `file:` URL that does
/// not parse.
fn local_sources(key: &str, value: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for part in value.split(|c: char| c.is_whitespace() || c == ',' || c == '|') {
        // `name=url` names an index.
        let url = match part.split_once('=') {
            Some((name, rest)) if !name.contains('/') && !name.contains(':') => rest,
            _ => part,
        };
        if url
            .get(..5)
            .is_some_and(|p| p.eq_ignore_ascii_case("file:"))
        {
            let path = url::Url::parse(url)
                .ok()
                .and_then(|u| u.to_file_path().ok())
                .ok_or_else(|| url.to_string())?;
            out.push(path.to_string_lossy().into_owned());
        } else if key.ends_with("FIND_LINKS") && !url.is_empty() && !url.contains("://") {
            out.push(url.to_string());
        }
    }
    Ok(out)
}

/// Why a variable in the environment of a program the app starts outside the
/// sandbox would let that program run code the sandbox can change, or None.
/// Covered: the search-path and file-list variables, the start-file, config,
/// environment and tool-folder variables, programs named by variable (Cargo's
/// runners, linkers and wrappers too), interpreter, tool and compiler options
/// that name a path, package indexes and link folders given as `file:` URLs
/// or paths, npm's and Yarn's settings, and every variable that moves an
/// inventory base (`HOME`, the XDG folders, `CARGO_HOME`, `RUSTUP_HOME`,
/// `NVM_DIR`, a `RUSTUP_TOOLCHAIN` path, ...). Variables that set git
/// configuration directly are refused. A path must be
/// absolute, have no `..` step and lie out of the sandbox's reach, or, for a
/// base variable, be a place the inventory already protects that variable's
/// files at. A list may not hold an empty entry, which means the current folder.
pub fn launch_env_problem(key: &str, value: &str) -> Option<String> {
    let refuse = |p: &str| {
        Some(format!(
            "its variable {key} names {p}, which the agent sandbox can change, so what the \
             server runs from there could be changed by an agent command. Use a folder \
             installed with Homebrew or in a toolchain folder Froglips protects, or leave \
             {key} out"
        ))
    };
    let not_absolute = |p: &str| {
        Some(format!(
            "its variable {key} names {p}, which is not an absolute path, so where it leads \
             is not known"
        ))
    };
    let base = crate::security_manifest::is_base_variable(key);
    let check = |f: &str| -> Option<String> {
        let p = Path::new(f);
        if !p.is_absolute() {
            return not_absolute(f);
        }
        if has_parent_step(p) {
            return Some(format!(
                "its variable {key} names {f}, a path with a `..` step; name the folder \
                 it leads to instead"
            ));
        }
        let known = base && crate::security_manifest::is_inventoried_base(key, p);
        if !known && !out_of_sandbox_reach(p) {
            return refuse(f);
        }
        None
    };
    if value.is_empty() {
        return None;
    }
    if sets_git_config(key) {
        return Some(format!(
            "its variable {key} sets git configuration, which can name programs git runs; \
             put that setting in a git config file Froglips protects, or leave {key} out"
        ));
    }
    let mut owned: Vec<String> = Vec::new();
    let mut paths: Vec<&str> = Vec::new();
    if FOLDER_LIST_VARS.contains(&key)
        || CODE_FOLDER_VARS.contains(&key)
        || FILE_LIST_VARS.contains(&key)
    {
        for d in value.split(':') {
            if d.is_empty() {
                return Some(format!(
                    "its variable {key} has an empty entry, which stands for the current \
                     folder; remove it"
                ));
            }
            paths.push(d);
        }
    } else if base {
        // Go reads GOPATH as a list.
        paths.extend(value.split(':').filter(|d| !d.is_empty()));
    } else if START_FILE_VARS.contains(&key) || STARTUP_FILE_VARS.contains(&key) {
        paths.push(value);
    } else if key == "RUSTUP_TOOLCHAIN" {
        paths.extend(Some(value).filter(|v| v.contains('/')));
    } else if is_program_var(key) {
        let first = value.split_whitespace().next().unwrap_or("");
        if first.contains('/') {
            paths.push(first);
        }
    } else if SOURCE_VARS.contains(&key) {
        match local_sources(key, value) {
            Ok(found) => owned = found,
            Err(bad) => return not_absolute(&bad),
        }
    } else if yarn_setting(key) {
        if value.contains('/') && !value.contains("://") {
            paths.push(value);
        }
    } else if let Some(setting) = npm_setting(key) {
        if setting == "node_options" {
            return launch_env_problem("NODE_OPTIONS", value)
                .map(|m| m.replace("NODE_OPTIONS", key));
        }
        if value.contains('/') && !value.contains("://") {
            paths.push(value);
        }
    } else if OPTION_VARS.contains(&key) || is_target_flags(key) {
        for word in value.split(|c: char| c.is_whitespace() || c == '\x1f') {
            let path = word.rsplit(['=', ':']).next().unwrap_or(word);
            if word.contains('/') && !path.starts_with('/') {
                return not_absolute(word);
            }
            if path.starts_with('/') {
                paths.push(path);
            }
        }
    }
    paths
        .into_iter()
        .chain(owned.iter().map(String::as_str))
        .find_map(check)
}

/// Cargo's per-target compiler flags (`CARGO_TARGET_<triple>_RUSTFLAGS`).
fn is_target_flags(key: &str) -> bool {
    key.starts_with("CARGO_TARGET_") && key.ends_with("_RUSTFLAGS")
}

/// The interpreter that the script at `p` runs when its `env` line is looked
/// up along `dirs`, as a program started with that `PATH` finds it. None for
/// a file that is no script or names its interpreter by absolute path.
pub fn env_interpreter_along(p: &Path, dirs: &[PathBuf]) -> Option<PathBuf> {
    use std::io::Read;
    let real = std::fs::canonicalize(p).ok()?;
    let mut head = Vec::new();
    std::fs::File::open(real)
        .ok()?
        .take(4096)
        .read_to_end(&mut head)
        .ok()?;
    let named = interpreter_in(&String::from_utf8_lossy(&head))?;
    if named.is_absolute() {
        return None;
    }
    dirs.iter()
        .filter(|d| d.is_absolute())
        .map(|d| d.join(&named))
        .find(|c| c.is_file())
}

/// An executable file at an absolute path, owned by root or this user and
/// writable by no one else.
fn runnable_file(p: &Path) -> bool {
    if !p.is_absolute() {
        return false;
    }
    let Ok(meta) = std::fs::metadata(p) else {
        return false;
    };
    // SAFETY: getuid has no preconditions.
    let me = unsafe { libc::getuid() };
    let mode = meta.permissions().mode();
    meta.is_file()
        && mode & 0o111 != 0
        && mode & 0o022 == 0
        && (meta.uid() == 0 || meta.uid() == me)
}

/// Home's own folders for the user's documents and projects.
pub(crate) const USER_FOLDERS: &[&str] = &[
    "Applications",
    "Desktop",
    "Developer",
    "Documents",
    "Downloads",
    "Library",
    "Movies",
    "Music",
    "Pictures",
    "Public",
    "Sites",
];

/// A folder that is not locked for a program's sake, so a program that loads
/// code from it is not trusted: `/`, home or a folder above it, one of home's
/// [`USER_FOLDERS`], or a project the agent may work in (a folder inside a
/// git work tree, or one holding such a work tree). Work trees of tools
/// installed in home's hidden folders or `~/Library` (pyenv, nvm) and the
/// Homebrew prefix do not count.
pub(crate) fn unlockable(dir: &Path, home: Option<&Path>) -> bool {
    if dir.parent().is_none() || home.is_some_and(|h| h.starts_with(dir)) {
        return true;
    }
    if let Some(rest) = home.and_then(|h| dir.strip_prefix(h).ok()) {
        let mut parts = rest.components();
        let first = parts
            .next()
            .map(|c| c.as_os_str().to_string_lossy().into_owned());
        if parts.next().is_none() && first.as_deref().is_some_and(|f| USER_FOLDERS.contains(&f)) {
            return true;
        }
    }
    let tool_install = |d: &Path| {
        d.ancestors().any(|a| a.join("bin/brew").is_file())
            || home.is_some_and(|h| {
                d.strip_prefix(h)
                    .ok()
                    .and_then(|r| r.components().next())
                    .is_some_and(|c| {
                        let c = c.as_os_str().to_string_lossy();
                        c.starts_with('.') || c == "Library"
                    })
            })
    };
    let work_tree = |d: &Path| d.join(".git").exists() && !tool_install(d);
    let above_home = |d: &Path| home.is_some_and(|h| h.starts_with(d));
    if dir
        .ancestors()
        .take_while(|a| a.parent().is_some() && !above_home(a))
        .any(work_tree)
    {
        return true;
    }
    std::fs::read_dir(dir).is_ok_and(|rd| {
        rd.flatten()
            .take(4096)
            .any(|e| e.file_type().is_ok_and(|t| t.is_dir()) && work_tree(&e.path()))
    })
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
            out.push(crate::util::lexically_normalize(&site.join(line)));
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
            out.push(crate::util::lexically_normalize(Path::new(s)));
        }
        rest = &after[j + 1..];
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
    // A launcher that runs a toolchain from another folder (a rustup proxy).
    if let Some(name) = real.file_name().and_then(|n| n.to_str()) {
        for d in crate::security_manifest::dispatched_folders(name, home) {
            push(d);
        }
    }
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
        // The file the script runs on, as found: a link there is code too.
        if !out.contains(&interpreter) {
            out.push(interpreter.clone());
        }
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

/// Every path the app runs one of the programs of [`APP_PROGRAMS`] from, and
/// every folder that copy loads code from, when this user can change it. The
/// copy is the one [`find`] would choose: the first in [`lookup_order`],
/// outside `PATH`, that is a [`runnable_file`] and loads code from no
/// [`unlockable`] folder. Copies after it, and copies that load code from a
/// project, are left writable and so are not trusted. The system folders this
/// user can write to, whole, and the paths in [`chosen_programs`] are kept
/// even when missing. All are write-protected like the manifest's rows, so a
/// sandboxed child cannot change code the app later runs outside the sandbox.
/// The folders are found anew for each child: a program installed or upgraded
/// later is protected from then on, and what was in its folders before is
/// trusted as it is.
pub fn runtime_folders(home: Option<&Path>) -> Vec<PathBuf> {
    runtime_folders_with(home, &chosen_programs())
}

fn runtime_folders_with(home: Option<&Path>, chosen: &[PathBuf]) -> Vec<PathBuf> {
    let changeable =
        |f: &Path| writable_by_me(f) || f.parent().is_none_or(|d| !d.exists() || writable_by_me(d));
    let mut out: Vec<PathBuf> = Vec::new();
    let add = |f: PathBuf, out: &mut Vec<PathBuf>| {
        let too_wide = f.parent().is_none() || home.is_some_and(|h| h.starts_with(&f));
        if !too_wide && changeable(&f) && !out.contains(&f) {
            out.push(f);
        }
    };
    let mut outside_path = system_dirs();
    // A new program in one of these would shadow a system command for the app
    // and for the user's own terminal.
    for d in &outside_path {
        add(d.clone(), &mut out);
    }
    for p in chosen {
        add(p.clone(), &mut out);
    }
    if let Some(h) = home {
        outside_path.extend(HOME_DIRS.iter().map(|d| h.join(d)));
    }
    for name in APP_PROGRAMS {
        let candidates = own_copies(name, home, chosen)
            .into_iter()
            .chain(outside_path.iter().map(|d| d.join(name)));
        for p in candidates {
            if !runnable_file(&p) {
                continue;
            }
            let folders = code_folders(&p, home);
            if folders.iter().any(|f| unlockable(f, home)) {
                continue;
            }
            add(p, &mut out);
            for f in folders {
                add(f, &mut out);
            }
            break;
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

    /// Leaves this machine's system folders out of the lookup until dropped.
    struct NoSystemDirs;
    impl NoSystemDirs {
        fn new() -> Self {
            SYSTEM_FOR_TESTS.with(|s| *s.borrow_mut() = Some(Vec::new()));
            NoSystemDirs
        }
    }
    impl Drop for NoSystemDirs {
        fn drop(&mut self) {
            SYSTEM_FOR_TESTS.with(|s| *s.borrow_mut() = None);
        }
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
        let _system = NoSystemDirs::new();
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
        // So are the other tools uv keeps: the links in ~/.local/bin run them.
        assert!(rows.blocks_write(&home.join(".local/share/uv/tools/ruff/x.pth")));
        // So is uv's cache, whose environments uvx starts again.
        assert!(rows.blocks_write(&home.join(".cache/uv/archive-v0/x.py")));
        // The environment's base Python does not read the user's own packages.
        assert!(
            !code_folders(&env.join("bin/hf"), Some(&home)).contains(&home.join("Library/Python"))
        );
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
        let _system = NoSystemDirs::new();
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
        let _system = NoSystemDirs::new();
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
        let _system = NoSystemDirs::new();
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let chosen = venv(&root.join("tools/llmpm-env"), &base);
        let folders = runtime_folders_with(Some(&home), std::slice::from_ref(&chosen));
        for want in [
            chosen,
            root.join("tools/llmpm-env"),
            root.join("pythons/3.99"),
        ] {
            assert!(folders.contains(&want), "{want:?}: {folders:?}");
        }
        assert!(!runtime_folders_with(Some(&home), &[]).contains(&root.join("tools/llmpm-env")));
    }

    /// A project with its own environment, its source installed editable.
    fn project_with_editable_install(home: &Path, base: &Path) -> PathBuf {
        let proj = home.join("Documents/code/tool");
        std::fs::create_dir_all(proj.join(".git")).unwrap();
        std::fs::create_dir_all(proj.join("src/tool")).unwrap();
        let env = proj.join(".venv");
        venv(&env, base);
        std::fs::write(
            env.join("lib/python3.99/site-packages/easy-install.pth"),
            format!("{}\n", proj.display()),
        )
        .unwrap();
        script(&env.join("bin/llmpm"), &env.join("bin/python3"));
        proj
    }

    #[test]
    fn only_the_copy_the_app_runs_has_its_code_protected() {
        let _system = NoSystemDirs::new();
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let chosen = venv(&home.join(".venvs/mlx"), &base);
        // Another copy, in an environment of its own that no protected
        // program folder leads to.
        let other_env = root.join("other-env");
        let other = venv(&other_env, &base);
        link(&other, &root.join("loose/hf"));
        let rows = rows_for(&home);
        assert!(trusted_in(&chosen, Some(&home), &rows));
        assert!(rows.blocks_write(&root.join("pythons/3.99/lib/os.py")));
        assert!(!rows.blocks_write(&other_env.join("lib/python3.99/site-packages/x.pth")));
        assert!(!trusted_in(&root.join("loose/hf"), Some(&home), &rows));
        // Linked from ~/.local/bin, the user's own terminal runs it from
        // there, so its environment is protected too.
        link(&other, &home.join(".local/bin/hf"));
        let rows = rows_for(&home);
        assert!(rows.blocks_write(&other_env.join("lib/python3.99/site-packages/x.pth")));
        assert!(trusted_in(&home.join(".local/bin/hf"), Some(&home), &rows));
    }

    #[test]
    fn a_program_that_loads_code_from_a_project_leaves_the_project_writable() {
        let _system = NoSystemDirs::new();
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let base = root.join("pythons/3.99/bin/python3.99");
        exe(&base, 0o755);
        let proj = project_with_editable_install(&home, &base);
        // llmpm linked from the project, and llmpm's own environment made
        // from the project's Python.
        link(
            &proj.join(".venv/bin/llmpm"),
            &home.join(".local/bin/llmpm"),
        );
        let own = venv(&home.join(".llmpm/venv"), &proj.join(".venv/bin/python3"));
        std::fs::rename(&own, home.join(".llmpm/venv/bin/llmpm")).unwrap();
        let rows = rows_for(&home);
        for p in [
            proj.join("src/tool/main.py"),
            proj.join("README.md"),
            proj.join(".venv/lib/python3.99/site-packages/dep/x.py"),
        ] {
            assert!(!rows.blocks_write(&p), "{p:?}");
        }
        // The link llmpm's own environment reaches its Python through may
        // not be repointed.
        assert!(rows.blocks_write(&proj.join(".venv/bin/python3")));
        for p in [
            home.join(".local/bin/llmpm"),
            home.join(".llmpm/venv/bin/llmpm"),
        ] {
            assert!(!trusted_in(&p, Some(&home), &rows), "{p:?}");
        }
        assert!(unlockable(&proj, Some(&home)));
        assert!(unlockable(&proj.join(".venv"), Some(&home)));
        assert!(unlockable(&home.join("Documents/code"), Some(&home)));
        assert!(unlockable(&home.join("Documents"), Some(&home)));
        // Once llmpm has an environment of its own, it is trusted again.
        std::fs::remove_dir_all(home.join(".llmpm/venv")).unwrap();
        let own = venv(&home.join(".llmpm/venv"), &base);
        std::fs::rename(&own, home.join(".llmpm/venv/bin/llmpm")).unwrap();
        let rows = rows_for(&home);
        assert!(trusted_in(
            &home.join(".llmpm/venv/bin/llmpm"),
            Some(&home),
            &rows
        ));
        assert!(!rows.blocks_write(&proj.join("src/tool/main.py")));
    }

    #[test]
    fn tools_cloned_into_hidden_home_folders_can_still_be_protected() {
        let _system = NoSystemDirs::new();
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        // pyenv is a git clone in home, with its Pythons inside it.
        std::fs::create_dir_all(home.join(".pyenv/.git")).unwrap();
        let base = home.join(".pyenv/versions/3.99.1/bin/python3.99");
        exe(&base, 0o755);
        let hf = venv(&home.join(".venvs/mlx"), &base);
        let rows = rows_for(&home);
        assert!(!unlockable(
            &home.join(".pyenv/versions/3.99.1"),
            Some(&home)
        ));
        assert!(rows.blocks_write(&home.join(".pyenv/versions/3.99.1/lib/python3.99/os.py")));
        assert!(trusted_in(&hf, Some(&home), &rows));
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
            // A new name there would shadow a system command too.
            assert!(rows.blocks_write(&dir.join("some-other-tool")));
        }
    }

    /// A rustup proxy in a protected folder is trusted only through the
    /// toolchain folder it runs: that folder is among the code it loads.
    #[test]
    fn a_rustup_proxy_counts_the_toolchains_it_runs() {
        let _system = NoSystemDirs::new();
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        let rustup = home.join(".cargo/bin/rustup");
        exe(&rustup, 0o755);
        // A program, not a script.
        std::fs::write(&rustup, [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
        link(&rustup, &home.join(".cargo/bin/cargo"));
        std::fs::create_dir_all(home.join(".rustup/toolchains/stable/bin")).unwrap();
        let cargo = home.join(".cargo/bin/cargo");
        assert!(code_folders(&cargo, Some(&home)).contains(&home.join(".rustup")));
        // With the toolchains protected (the manifest does), it is trusted.
        assert!(trusted_in(&cargo, Some(&home), &rows_for(&home)));
        // With only the proxy's folder protected, what it runs stays open.
        let only_bin = crate::security_manifest::ProtectedRows {
            write: vec![home.join(".cargo/bin")],
            ..Default::default()
        };
        assert!(!trusted_in(&cargo, Some(&home), &only_bin));
    }

    /// A program counts as out of the sandbox's reach only where the sandbox
    /// itself denies writes (a project's `.froglips` folder is one); a `.git`
    /// folder, which only the file tools refuse, does not.
    #[test]
    fn only_what_the_sandbox_denies_makes_a_program_trusted() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let in_git = root.join("p/.git/node");
        let in_froglips = root.join("p/.froglips/node");
        let guarded = home.join(".local/bin/node");
        for p in [&in_git, &in_froglips, &guarded] {
            exe(p, 0o755);
        }
        let rows = rows_for(&home);
        assert!(rows.blocks_write(&in_git) && rows.blocks_write(&in_froglips));
        assert!(!trusted_in(&in_git, Some(&home), &rows));
        assert!(rows.cage_blocks_write(&in_froglips));
        assert!(trusted_in(&in_froglips, Some(&home), &rows));
        assert!(!out_of_sandbox_reach(&root.join("p/.git")));
        assert!(trusted_in(&guarded, Some(&home), &rows));
    }

    #[test]
    fn a_launch_environment_may_name_only_folders_the_sandbox_cannot_change() {
        let t = tempfile::tempdir().unwrap();
        let open = std::fs::canonicalize(t.path()).unwrap();
        let o = open.to_string_lossy().into_owned();
        for (k, v) in [
            ("PATH", format!("{o}:/usr/bin")),
            ("PATH", "/usr/bin:bin".to_string()),
            ("NODE_PATH", o.clone()),
            ("PYTHONPATH", format!("/usr/lib:{o}/src")),
            ("RUSTUP_HOME", o.clone()),
            ("RUSTUP_TOOLCHAIN", format!("{o}/tc")),
            (
                "NODE_OPTIONS",
                format!("--max-old-space-size=4096 --require {o}/x.js"),
            ),
            ("NODE_OPTIONS", "--import=./x.mjs".to_string()),
            ("JAVA_TOOL_OPTIONS", format!("-javaagent:{o}/a.jar")),
            ("BASH_ENV", format!("{o}/env.sh")),
            ("OPENSSL_CONF", format!("{o}/openssl.cnf")),
        ] {
            assert!(launch_env_problem(k, &v).is_some(), "{k}={v}");
        }
        for (k, v) in [
            ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
            ("RUSTUP_TOOLCHAIN", "stable"),
            (
                "NODE_OPTIONS",
                "--max-old-space-size=4096 --enable-source-maps",
            ),
            ("OPENSSL_CONF", "/etc/ssl/openssl.cnf"),
            ("API_TOKEN", "anything"),
            ("NODE_PATH", ""),
        ] {
            assert_eq!(launch_env_problem(k, v), None, "{k}={v}");
        }
        let msg = launch_env_problem("PATH", &format!("{o}:/usr/bin")).unwrap();
        assert!(msg.contains("PATH") && msg.contains(&o), "{msg}");
    }

    /// The check reads a path the way the kernel does: a `..` step, a link
    /// to a writable folder, a missing folder in a writable one and an empty
    /// list entry are all refused, as are the variables that move what a
    /// launcher runs or reads (bases, config files, programs, npm settings).
    #[test]
    fn a_launch_environment_is_judged_where_the_kernel_resolves_it() {
        let t = tempfile::tempdir().unwrap();
        let open = std::fs::canonicalize(t.path()).unwrap();
        let o = open.to_string_lossy().into_owned();
        let up = "../".repeat(open.components().count());
        for (k, v) in [
            ("PATH", format!("/opt/homebrew/{up}{}", &o[1..])),
            ("PATH", format!("/usr/bin/..{o}")),
            ("PATH", "/usr/bin:".to_string()),
            ("PATH", "/usr/bin::/bin".to_string()),
            (
                "NODE_OPTIONS",
                format!("--require=/opt/homebrew/{up}{}/x.js", &o[1..]),
            ),
            ("CARGO_HOME", o.clone()),
            ("HOME", o.clone()),
            ("XDG_CONFIG_HOME", o.clone()),
            ("NVM_DIR", o.clone()),
            ("GOPATH", format!("/usr/local:{o}")),
            ("NPM_CONFIG_CACHE", format!("{o}/npm")),
            ("npm_config_userconfig", format!("{o}/npmrc")),
            ("Npm_Config_Prefix", o.clone()),
            ("npm_config_node_options", format!("--require {o}/x.js")),
            ("UV_TOOL_DIR", o.clone()),
            ("UV_CACHE_DIR", o.clone()),
            ("BUN_INSTALL_CACHE_DIR", o.clone()),
            ("DENO_DIR", o.clone()),
            ("GIT_EXEC_PATH", o.clone()),
            ("GIT_CONFIG_GLOBAL", format!("{o}/gitconfig")),
            ("KUBECONFIG", format!("/etc/k:{o}/kube")),
            ("DOCKER_CONFIG", o.clone()),
            ("AWS_CONFIG_FILE", format!("{o}/aws")),
            ("GIT_SSH_COMMAND", format!("{o}/ssh -v")),
            ("GOFLAGS", format!("-toolexec={o}/x")),
            ("ZDOTDIR", o.clone()),
            // A folder that does not exist yet, in a folder anyone may fill.
            ("PATH", format!("{o}/not/made/yet")),
            // What only the file tools refuse is still writable in the cage.
            ("PATH", format!("{o}/p/.git:/usr/bin")),
            ("NODE_OPTIONS", format!("--require={o}/p/.git/x.js")),
            ("NODE_OPTIONS", format!("--require={o}/p/.env.cjs")),
            ("NODE_OPTIONS", format!("--require={o}/p/x.p12")),
            ("PYTHONPATH", format!("{o}/p/.git")),
            ("PYTHONSTARTUP", format!("{o}/p/.envrc.py")),
            ("BASH_ENV", format!("{o}/p/.env")),
            ("GIT_CONFIG_GLOBAL", format!("{o}/p/.git/cfg")),
            // Variables that pick an interpreter, environment or program.
            ("UV_PYTHON", format!("{o}/py/bin/python3")),
            ("UV_PROJECT_ENVIRONMENT", format!("{o}/venv")),
            ("UV_PROJECT_ENVIRONMENT", ".venv".to_string()),
            ("VIRTUAL_ENV", format!("{o}/venv")),
            ("CONDA_PREFIX", format!("{o}/conda")),
            ("PYTHONEXECUTABLE", format!("{o}/py")),
            ("PERLLIB", format!("/usr/lib:{o}/perl")),
            ("BUNDLE_GEMFILE", format!("{o}/Gemfile")),
            ("GIT_DIR", format!("{o}/p/.git")),
            (
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER",
                format!("{o}/run"),
            ),
            ("CARGO_TARGET_X86_64_APPLE_DARWIN_LINKER", format!("{o}/ld")),
            ("CARGO_BUILD_RUSTC_WRAPPER", format!("{o}/wrap")),
            ("CARGO_REGISTRY_CREDENTIAL_PROVIDER", format!("{o}/cred")),
            ("RUSTFLAGS", format!("-C linker={o}/ld")),
            ("YARN_YARN_PATH", format!("{o}/yarn.cjs")),
            ("GIT_PROXY_COMMAND", format!("{o}/proxy")),
            // Package sources given as local folders.
            ("UV_INDEX_URL", format!("file://{o}/index")),
            ("UV_DEFAULT_INDEX", format!("file://{o}/index")),
            ("UV_INDEX", format!("local=file://{o}/index")),
            ("PIP_INDEX_URL", format!("file://{o}/index")),
            (
                "PIP_EXTRA_INDEX_URL",
                format!("https://pypi.org/simple file://{o}/i"),
            ),
            ("UV_FIND_LINKS", format!("{o}/wheels")),
            ("PIP_FIND_LINKS", format!("file://{o}/wheels")),
            (
                "GOPROXY",
                format!("https://proxy.golang.org,file://{o}/mods,direct"),
            ),
            ("UV_INDEX_URL", "file://otherhost/x".to_string()),
            // Settings git takes straight from the environment.
            ("GIT_CONFIG_COUNT", "1".to_string()),
            ("GIT_CONFIG_KEY_0", "core.sshCommand".to_string()),
            ("GIT_CONFIG_VALUE_0", "x".to_string()),
            ("GIT_CONFIG_PARAMETERS", "'core.pager=x'".to_string()),
        ] {
            assert!(launch_env_problem(k, &v).is_some(), "{k}={v}");
        }
        // A project's `.froglips` folder is write-denied in the cage too.
        assert_eq!(
            launch_env_problem("PATH", &format!("{o}/p/.froglips")),
            None
        );
        let home = dirs::home_dir().unwrap();
        let h = |rel: &str| home.join(rel).to_string_lossy().into_owned();
        for (k, v) in [
            ("PATH", "/opt/homebrew/bin:/usr/bin".to_string()),
            ("HOME", h("")),
            ("CARGO_HOME", h(".cargo")),
            ("RUSTUP_HOME", h(".rustup")),
            ("XDG_CONFIG_HOME", h(".config")),
            ("ZDOTDIR", h(".config/zsh")),
            ("NVM_DIR", h(".nvm")),
            (
                "npm_config_registry",
                "https://registry.npmjs.org/".to_string(),
            ),
            ("npm_config_cache", "/srv/npm".to_string()),
            ("GIT_SSH_COMMAND", "ssh -o BatchMode=yes".to_string()),
            ("GIT_CONFIG_GLOBAL", h(".gitconfig")),
            ("EDITOR", "vim".to_string()),
            ("PATH", String::new()),
            ("UV_PYTHON", "3.12".to_string()),
            ("UV_INDEX_URL", "https://pypi.org/simple".to_string()),
            ("GOPROXY", "https://proxy.golang.org,direct".to_string()),
            ("PIP_FIND_LINKS", "https://example.org/wheels".to_string()),
            (
                "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER",
                "qemu-aarch64".to_string(),
            ),
            ("RUSTFLAGS", "-C target-cpu=native".to_string()),
            ("YARN_ENABLE_TELEMETRY", "0".to_string()),
            ("VIRTUAL_ENV", "/usr/local/venv".to_string()),
        ] {
            assert_eq!(launch_env_problem(k, &v), None, "{k}={v}");
        }
    }

    /// A folder is out of reach only where it really is: a link in a
    /// protected folder to a writable one is not, and neither is a folder
    /// that does not exist yet below a writable one.
    #[test]
    fn a_folder_is_judged_where_its_links_lead() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("locked")).unwrap();
        std::fs::create_dir_all(root.join("open")).unwrap();
        symlink(root.join("open"), root.join("locked/bin")).unwrap();
        std::fs::create_dir_all(root.join("locked/real")).unwrap();
        let rows = crate::security_manifest::ProtectedRows {
            write: vec![root.join("locked")],
            ..Default::default()
        };
        assert!(fixed_in(&root.join("locked/real"), &rows));
        assert!(!fixed_in(&root.join("locked/bin"), &rows));
        assert!(!fixed_in(&root.join("open/a/b/c"), &rows));
        assert!(fixed_in(Path::new("/no-such-folder-froglips/a/b"), &rows));
    }

    /// pnpm's home holds only protected entries but its store, so naming it
    /// on PATH is accepted, while the store itself stays writable.
    #[test]
    fn a_folder_whose_every_entry_is_protected_counts_as_fixed() {
        let home = dirs::home_dir().unwrap();
        let rows = crate::security_manifest::ProtectedRows::for_home(Some(&home));
        assert!(fixed_in(&home.join("Library/pnpm"), &rows));
        assert!(!fixed_in(&home.join("Library/pnpm/store"), &rows));
        assert!(!fixed_in(&home.join("Library"), &rows));
        let pnpm = home.join("Library/pnpm").to_string_lossy().into_owned();
        assert_eq!(
            launch_env_problem("PATH", &format!("{pnpm}:/usr/bin")),
            None
        );
    }

    #[test]
    fn an_env_line_is_looked_up_along_the_path_the_program_gets() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let launcher = root.join("bin/npx");
        std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        std::fs::write(&launcher, "#!/usr/bin/env node\n").unwrap();
        exe(&root.join("a/node"), 0o755);
        exe(&root.join("b/node"), 0o755);
        let along = |dirs: &[&str]| {
            env_interpreter_along(
                &launcher,
                &dirs.iter().map(|d| root.join(d)).collect::<Vec<_>>(),
            )
        };
        assert_eq!(along(&["b", "a"]), Some(root.join("b/node")));
        assert_eq!(along(&["missing", "a"]), Some(root.join("a/node")));
        assert_eq!(along(&["missing"]), None);
        std::fs::write(&launcher, "#!/usr/bin/python3\n").unwrap();
        assert_eq!(along(&["a"]), None);
    }

    #[test]
    fn a_node_script_loads_its_package_folder() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let js = root.join("lib/node_modules/@acme/tool/bin/tool.js");
        script(&js, Path::new("/usr/bin/true"));
        assert!(code_folders(&js, None).contains(&root.join("lib/node_modules/@acme/tool")));
    }

    /// Uses `dirs` as the system folders until dropped.
    struct SystemDirs;
    impl SystemDirs {
        fn new(dirs: Vec<PathBuf>) -> Self {
            SYSTEM_FOR_TESTS.with(|s| *s.borrow_mut() = Some(dirs));
            SystemDirs
        }
    }
    impl Drop for SystemDirs {
        fn drop(&mut self) {
            SYSTEM_FOR_TESTS.with(|s| *s.borrow_mut() = None);
        }
    }

    #[test]
    fn the_interpreter_a_script_names_is_part_of_its_code() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let home = root.join("home");
        let tool = home.join(".local/bin/tool");
        std::fs::create_dir_all(tool.parent().unwrap()).unwrap();
        std::fs::write(&tool, "#!/usr/bin/env node\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let rows = rows_for(&home);
        // Found in a folder the sandbox can write: the script is not trusted.
        let loose = root.join("bin/node");
        exe(&loose, 0o755);
        {
            let _system = SystemDirs::new(vec![root.join("bin")]);
            assert!(code_folders(&tool, Some(&home)).contains(&loose));
            assert!(!trusted_in(&tool, Some(&home), &rows));
        }
        // Found where it is protected: trusted.
        let kept = home.join(".cargo/bin/node");
        exe(&kept, 0o755);
        let _system = SystemDirs::new(vec![home.join(".cargo/bin")]);
        assert!(trusted_in(&tool, Some(&home), &rows));
    }

    #[test]
    fn the_search_path_lists_the_lookup_folders_in_order() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("a");
        let b = t.path().join("b");
        let _system = SystemDirs::new(vec![a.clone(), b.clone(), a.clone()]);
        let path = search_path();
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(&dirs[..2], &[a.clone(), b]);
        assert_eq!(dirs.iter().filter(|d| **d == a).count(), 1);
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
            ".venvs/mlx-vlm/bin/mlx_vlm.server",
            ".venvs/mlx-vlm/lib/python3.12/site-packages/x.pth",
            ".venvs/other/bin/python",
            ".llmpm/venv/bin/llmpm",
            // What the launchers' next install fetches.
            ".npmrc",
            ".config/uv/uv.toml",
        ] {
            assert!(rows.blocks_write(&home.join(p)), "{p}");
        }
        for p in [
            "/opt/homebrew/bin/ollama",
            "/usr/local/bin/mlx_lm.server",
            "/opt/homebrew/etc/openssl@3/openssl.cnf",
            "/opt/homebrew/etc/npmrc",
            "/usr/local/etc/gitconfig",
        ] {
            assert!(rows.blocks_write(Path::new(p)), "{p}");
        }
        // Ordinary build output stays writable.
        assert!(!rows.blocks_write(&home.join(".cargo/registry/cache/x")));
        assert!(!rows.blocks_write(&home.join(".llmpm/cache/x")));
        // The models llmpm serve loads are not.
        assert!(rows.blocks_write(&home.join(".llmpm/models/x")));
        assert!(rows.blocks_write(&home.join(".llmpm/registry.json")));
    }

    #[test]
    fn a_package_source_with_non_ascii_letters_is_read() {
        let got = super::local_sources("UV_FIND_LINKS", "/abc\u{e9}").unwrap();
        assert_eq!(got, vec!["/abc\u{e9}".to_string()]);
    }
}
