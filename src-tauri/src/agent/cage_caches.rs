//! Caches of a sandboxed command's own.
//!
//! Some tools keep in their cache what they later start or load without
//! checking it again: packages a launcher installed, downloaded browsers and
//! apps, their own compiled code. In home those caches are protected rows of
//! the manifest, since programs outside the sandbox use them. So that the
//! tools still work inside it, a command gets a cache folder of its own, and
//! the variable of each tool names a folder in there. Browsers the user
//! already has are copied into it, so tests find them.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use super::shell::{confined_command, private_folder, sbpl_quote};

/// This user's temporary folder as the system names it
/// (`_CS_DARWIN_USER_TEMP_DIR`), which Apple's tools use whatever `TMPDIR`
/// says.
pub(crate) fn named_user_temp_dir() -> Option<PathBuf> {
    confstr_path(libc::_CS_DARWIN_USER_TEMP_DIR)
}

/// [`named_user_temp_dir`], where it really is.
pub(crate) fn user_temp_dir() -> Option<PathBuf> {
    named_user_temp_dir().and_then(|p| std::fs::canonicalize(p).ok())
}

/// This user's cache folder (`_CS_DARWIN_USER_CACHE_DIR`), where it really is.
pub(crate) fn user_cache_dir() -> Option<PathBuf> {
    confstr_path(libc::_CS_DARWIN_USER_CACHE_DIR).and_then(|p| std::fs::canonicalize(p).ok())
}

fn confstr_path(name: libc::c_int) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 1024];
    // SAFETY: the buffer is valid for its whole length, which is passed.
    let n = unsafe { libc::confstr(name, buf.as_mut_ptr().cast(), buf.len()) };
    if n == 0 || n > buf.len() {
        return None;
    }
    buf.truncate(n - 1);
    let p = PathBuf::from(std::ffi::OsStr::from_bytes(&buf));
    p.is_absolute().then_some(p)
}

/// The cache folder of a command whose temporary folder is `own`: the folder
/// of the same name in this user's cache folder, which the system does not
/// empty every few days as it does the temporary one. Inside `own` when that
/// is somewhere else.
pub(crate) fn own_cache_of(own: &Path) -> PathBuf {
    let beside = || {
        if own.parent()? != user_temp_dir()? {
            return None;
        }
        Some(user_cache_dir()?.join(own.file_name()?))
    };
    beside().unwrap_or_else(|| own.join("caches"))
}

/// How a tool keeps the browsers or apps it downloads in its cache.
#[derive(Clone, Copy)]
struct Downloads {
    /// How many folders deep one download is.
    depth: usize,
    /// An entry every finished download holds.
    marker: Option<&'static str>,
}

/// A tool with a cache of its own in the sandbox.
struct Tool {
    /// The variable that moves its cache.
    var: &'static str,
    /// The folder's name in the command's own cache folder.
    folder: &'static str,
    /// Where the cache is in home, a protected row.
    in_home: &'static [&'static str],
    /// Set when what is in home is copied for the command.
    downloads: Option<Downloads>,
}

const TOOLS: &[Tool] = &[
    Tool {
        var: "npm_config_cache",
        folder: "npm",
        in_home: &[".npm"],
        downloads: None,
    },
    Tool {
        var: "UV_CACHE_DIR",
        folder: "uv",
        in_home: &[".cache/uv"],
        downloads: None,
    },
    Tool {
        var: "DENO_DIR",
        folder: "deno",
        in_home: &["Library/Caches/deno", ".cache/deno"],
        downloads: None,
    },
    Tool {
        var: "HOMEBREW_CACHE",
        folder: "Homebrew",
        in_home: &["Library/Caches/Homebrew"],
        downloads: None,
    },
    Tool {
        var: "PLAYWRIGHT_BROWSERS_PATH",
        folder: "ms-playwright",
        in_home: &["Library/Caches/ms-playwright"],
        downloads: Some(Downloads {
            depth: 1,
            marker: Some("INSTALLATION_COMPLETE"),
        }),
    },
    Tool {
        var: "PUPPETEER_CACHE_DIR",
        folder: "puppeteer",
        in_home: &[".cache/puppeteer"],
        // <browser>/<platform and version>
        downloads: Some(Downloads {
            depth: 2,
            marker: None,
        }),
    },
    Tool {
        var: "CYPRESS_CACHE_FOLDER",
        folder: "Cypress",
        in_home: &["Library/Caches/Cypress"],
        downloads: Some(Downloads {
            depth: 1,
            marker: Some("Cypress.app"),
        }),
    },
    Tool {
        var: "electron_config_cache",
        folder: "electron",
        in_home: &["Library/Caches/electron"],
        downloads: None,
    },
    Tool {
        var: "ELECTRON_BUILDER_CACHE",
        folder: "electron-builder",
        in_home: &["Library/Caches/electron-builder"],
        downloads: None,
    },
];

/// The value of `tool`'s variable outside the sandbox: a folder elsewhere, or
/// a word that means something else to the tool (`0` keeps Playwright's
/// browsers in the project), which stays as it is.
enum Outside {
    Unset,
    Folder(PathBuf),
    Word,
}

fn outside(tool: &Tool, inherited: &dyn Fn(&str) -> Option<OsString>) -> Outside {
    match inherited(tool.var).filter(|v| !v.is_empty()) {
        None => Outside::Unset,
        Some(v) if Path::new(&v).is_absolute() => Outside::Folder(PathBuf::from(v)),
        Some(_) => Outside::Word,
    }
}

/// The variables that keep a command whose temporary folder is `own` out of
/// the caches programs outside the sandbox load code from: the folders of
/// [`TOOLS`] in its own cache folder, and its own copies of the caches in the
/// shared temporary and cache folders that `cage_writes` refuses it (xcrun's
/// record of where the developer tools are, Clang's and Swift's compiled
/// modules). `inherited` reads the app's own variables. pnpm reads its
/// setting under npm's name, which npm warns about, so that one is given only
/// when `runs_pnpm`.
pub(crate) fn own_env(
    own: &Path,
    inherited: &dyn Fn(&str) -> Option<OsString>,
    runs_pnpm: bool,
) -> Vec<(&'static str, OsString)> {
    let cache = own_cache_of(own);
    let mut env = vec![
        ("xcrun_db", own.join("xcrun_db").into_os_string()),
        (
            "CLANG_MODULE_CACHE_PATH",
            cache.join("clang-modules").into_os_string(),
        ),
        ("pnpm_config_cache_dir", cache.join("pnpm").into_os_string()),
    ];
    if runs_pnpm {
        env.push(("npm_config_cache_dir", cache.join("pnpm").into_os_string()));
    }
    env.extend(
        TOOLS
            .iter()
            .filter(|t| !matches!(outside(t, inherited), Outside::Word))
            .map(|t| (t.var, cache.join(t.folder).into_os_string())),
    );
    env
}

/// Whether the command line `argv` names pnpm.
pub(crate) fn names_pnpm(argv: &[&str]) -> bool {
    argv.iter()
        .any(|a| a.contains("pnpm") || a.contains("pnpx"))
}

/// True when `key` names npm's cache setting in another letter case than
/// [`own_env`] does, which npm reads as the same setting.
pub(crate) fn shadows_own_env(key: &str) -> bool {
    key != "npm_config_cache" && key.eq_ignore_ascii_case("npm_config_cache")
}

/// The variable of the tool whose cache in `home` holds `p`.
pub(crate) fn tool_var_for(p: &Path, home: &Path) -> Option<&'static str> {
    TOOLS
        .iter()
        .find(|t| {
            t.in_home
                .iter()
                .any(|f| crate::security_manifest::path_under(p, &home.join(f)))
        })
        .map(|t| t.var)
}

/// Make the cache folder of a command whose temporary folder is `own`.
pub(crate) fn prepare(own: &Path) -> Option<PathBuf> {
    private_folder(&own_cache_of(own))
}

/// Copy the browsers and apps the user has downloaded, and the command's own
/// cache folder lacks, into it. A copy takes no space until it is changed.
/// `home` is the home folder, `own` the command's temporary folder.
pub(crate) fn copy_downloads(
    home: &Path,
    own: &Path,
    inherited: &dyn Fn(&str) -> Option<OsString>,
) {
    // One at a time, so two commands never fill in the same copy.
    static ONE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _one = ONE.lock();
    for tool in TOOLS {
        let Some(downloads) = tool.downloads else {
            continue;
        };
        let from: Vec<PathBuf> = match outside(tool, inherited) {
            Outside::Word => continue,
            Outside::Folder(f) => vec![f],
            Outside::Unset => tool.in_home.iter().map(|f| home.join(f)).collect(),
        };
        for from in from {
            for rel in finished(&from, downloads) {
                let cache = own_cache_of(own);
                let to = cache.join(tool.folder).join(&rel);
                if std::fs::symlink_metadata(&to).is_err() && prepare(own).is_some() {
                    copy_one(&from.join(&rel), &to, &cache);
                }
            }
        }
    }
}

/// The finished downloads in the cache `from`, relative to it.
fn finished(from: &Path, downloads: Downloads) -> Vec<PathBuf> {
    /// More than this many are no browsers.
    const MOST: usize = 64;
    let mut at = vec![PathBuf::new()];
    for _ in 0..downloads.depth {
        at = at
            .iter()
            .filter_map(|rel| Some((rel, std::fs::read_dir(from.join(rel)).ok()?)))
            .flat_map(|(rel, entries)| {
                entries
                    .flatten()
                    .filter(|e| {
                        !e.file_name().to_string_lossy().starts_with('.')
                            && e.file_type().is_ok_and(|t| t.is_dir())
                    })
                    .map(|e| rel.join(e.file_name()))
                    .collect::<Vec<_>>()
            })
            .take(MOST)
            .collect();
    }
    at.retain(|rel| {
        downloads
            .marker
            .is_none_or(|m| std::fs::symlink_metadata(from.join(rel).join(m)).is_ok())
    });
    at
}

/// Copy the folder `from` to `to`, inside `cache`. A command can change
/// `cache` at any time, a link in it included, so the copy is made by a
/// helper that may write nowhere else.
fn copy_one(from: &Path, to: &Path, cache: &Path) {
    const SCRIPT: &str = r#"mkdir -p "${2%/*}" && rm -rf "$2.part" &&
cp -cR "$1" "$2.part" && mv "$2.part" "$2""#;
    let rules = format!(
        "(deny network*)\n(allow file-write* (subpath {}))\n",
        sbpl_quote(&cache.to_string_lossy())
    );
    let (from, to) = (from.to_string_lossy(), to.to_string_lossy());
    let mut cmd = confined_command(&["/bin/sh", "-c", SCRIPT, "sh", &from, &to], &rules);
    let done = cmd
        .as_std_mut()
        .env("PATH", "/usr/bin:/bin")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !done {
        crate::diagnostics::warn_with(
            "shell",
            "a downloaded browser could not be copied for sandboxed commands; tests that need it \
             download their own",
            serde_json::json!({ "browser": from }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security_manifest::ProtectedRows;

    fn none(_: &str) -> Option<OsString> {
        None
    }

    #[test]
    fn a_command_has_a_cache_folder_beside_its_temporary_one() {
        let (Some(t), Some(c)) = (user_temp_dir(), user_cache_dir()) else {
            return;
        };
        assert_eq!(own_cache_of(&t.join("own")), c.join("own"));
        // Elsewhere it is inside the temporary folder.
        for own in [t.join("a/b"), PathBuf::from("/private/tmp/own")] {
            assert_eq!(own_cache_of(&own), own.join("caches"));
        }
    }

    /// Each tool that runs what is in its cache is pointed at a folder in the
    /// command's own cache folder, and its cache in home is a protected row.
    #[test]
    fn tools_that_run_their_cache_get_one_of_their_own() {
        let own = Path::new("/private/tmp/own");
        let env: std::collections::HashMap<_, _> = own_env(own, &none, false).into_iter().collect();
        for v in env.values() {
            assert!(Path::new(v).starts_with(own), "{v:?}");
        }
        assert!(!env.contains_key("npm_config_cache_dir"));
        assert!(own_env(own, &none, true)
            .iter()
            .any(|(k, _)| *k == "npm_config_cache_dir"));
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home_with_env(Some(home), &|_| None);
        for t in TOOLS {
            assert_eq!(
                env[t.var],
                own_cache_of(own).join(t.folder).into_os_string(),
                "{}",
                t.var
            );
            for f in t.in_home {
                let inside = home.join(f).join("x/y");
                assert!(rows.cage_blocks_write(&inside), "{f}");
                assert!(!rows.cage_blocks_read(&inside), "{f}");
                assert_eq!(tool_var_for(&inside, home), Some(t.var));
            }
            // Moved by its variable, the folder it names is protected too.
            let moved = |k: &str| (k == t.var).then(|| OsString::from("/Users/u/moved"));
            let rows = ProtectedRows::for_home_with_env(Some(home), &moved);
            assert!(
                rows.cage_blocks_write(Path::new("/Users/u/moved/x")),
                "{}",
                t.var
            );
        }
        assert_eq!(tool_var_for(&home.join("proj/x"), home), None);
        // A word is the user's choice, a folder is not used by commands.
        let word = |k: &str| (k == "PLAYWRIGHT_BROWSERS_PATH").then(|| OsString::from("0"));
        assert!(own_env(own, &word, false)
            .iter()
            .all(|(k, _)| *k != "PLAYWRIGHT_BROWSERS_PATH"));
        assert!(shadows_own_env("NPM_CONFIG_CACHE") && shadows_own_env("npm_config_CACHE"));
        assert!(!shadows_own_env("npm_config_cache") && !shadows_own_env("npm_config_prefix"));
        assert!(names_pnpm(&["/bin/sh", "-c", "cd x && pnpm dlx y"]));
        assert!(!names_pnpm(&["/bin/sh", "-c", "npm install"]));
    }

    /// Finished browser downloads are copied once, unfinished ones and other
    /// entries are not, and a link a command put in the copy's place leads
    /// the copy nowhere.
    #[test]
    fn downloaded_browsers_are_copied_for_commands() {
        let d = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(d.path()).unwrap();
        let (home, own) = (base.join("home"), base.join("own"));
        std::fs::create_dir_all(&own).unwrap();
        let put = |rel: &str| {
            let p = home.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "genuine").unwrap();
        };
        put("Library/Caches/ms-playwright/chromium-1/INSTALLATION_COMPLETE");
        put("Library/Caches/ms-playwright/chromium-1/mac/chrome");
        put("Library/Caches/ms-playwright/webkit-2/half");
        put("Library/Caches/ms-playwright/.links/x");
        put(".cache/puppeteer/chrome/mac_arm-131/chrome");
        put("Library/Caches/Cypress/13.0.0/Cypress.app/Contents/x");
        copy_downloads(&home, &own, &none);
        let cache = own_cache_of(&own);
        for there in [
            "ms-playwright/chromium-1/mac/chrome",
            "puppeteer/chrome/mac_arm-131/chrome",
            "Cypress/13.0.0/Cypress.app/Contents/x",
        ] {
            assert_eq!(
                std::fs::read_to_string(cache.join(there)).unwrap(),
                "genuine",
                "{there}"
            );
        }
        for not in ["ms-playwright/webkit-2", "ms-playwright/.links"] {
            assert!(!cache.join(not).exists(), "{not}");
        }
        // Changing the copy leaves the original, and it is not copied again.
        let copy = cache.join("ms-playwright/chromium-1/mac/chrome");
        std::fs::write(&copy, "changed").unwrap();
        copy_downloads(&home, &own, &none);
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), "changed");
        let original = home.join("Library/Caches/ms-playwright/chromium-1/mac/chrome");
        assert_eq!(std::fs::read_to_string(original).unwrap(), "genuine");

        if !super::super::shell::sandbox_active() {
            return;
        }
        let elsewhere = base.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::remove_dir_all(cache.join("ms-playwright")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, cache.join("ms-playwright")).unwrap();
        copy_downloads(&home, &own, &none);
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);
    }
}
