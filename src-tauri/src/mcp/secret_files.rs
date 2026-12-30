//! Variables a local MCP server is given as files: the value goes into a
//! 0600 file in a fresh 0700 folder inside the app's own data folder, which
//! agent commands can neither read nor change, and the server gets only its
//! path, in `<NAME>_FILE`. A process's environment can be read by other
//! programs of the same user; a file there cannot be read by agent commands.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

/// The variable a server reads the path of `name`'s file from.
pub fn file_variable(name: &str) -> String {
    format!("{name}_FILE")
}

/// Why `name` cannot be given as a file, if it cannot. The name becomes a
/// file name, so only letters, digits and `_` are taken.
pub fn name_problem(name: &str) -> Option<String> {
    let ok = !name.is_empty()
        && name.len() <= 128
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    (!ok).then(|| {
        format!(
            "the variable '{}' cannot be given as a file: use only letters, digits and _ in \
             its name",
            crate::mcp::confirm::shown(name)
        )
    })
}

/// Where the folders are kept.
fn root() -> Option<PathBuf> {
    crate::util::app_state_dir()
        .ok()
        .map(|d| d.join("mcp-secrets"))
}

/// The files of one running server. Dropping it removes them.
pub struct SecretFiles {
    dir: PathBuf,
}

impl SecretFiles {
    /// Write each `(name, value)` to its own file for `server` and return the
    /// files with the `<NAME>_FILE` variables that point at them.
    pub fn write(
        server: &str,
        values: &[(String, String)],
    ) -> Result<(Self, Vec<(String, String)>), String> {
        let root = root().ok_or("the app's data folder could not be found")?;
        Self::write_in(&root, server, values)
    }

    fn write_in(
        root: &Path,
        server: &str,
        values: &[(String, String)],
    ) -> Result<(Self, Vec<(String, String)>), String> {
        let fail = |what: &str, e: std::io::Error| format!("could not {what}: {e}");
        private_dir(root).map_err(|e| fail("make the folder for its files", e))?;
        let tag = crate::mlx_server::random_hex().map_err(|e| e.to_string())?;
        let dir = root.join(format!("{}-{server}-{}", std::process::id(), &tag[..16]));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| fail("make the folder for its files", e))?;
        let files = Self { dir };
        let mut vars = Vec::new();
        for (name, value) in values {
            if let Some(problem) = name_problem(name) {
                return Err(problem);
            }
            let path = files.dir.join(name);
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)
                .map_err(|e| fail("write the file for a variable", e))?;
            f.write_all(value.as_bytes())
                .map_err(|e| fail("write the file for a variable", e))?;
            vars.push((file_variable(name), path.to_string_lossy().into_owned()));
        }
        Ok((files, vars))
    }

    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for SecretFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// `dir` as a folder only this user can open, not reached through a link.
fn private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {
            if m.permissions().mode() & 0o077 != 0 {
                std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        }
        Ok(_) => Err(std::io::Error::other("it is not a folder")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::DirBuilder::new().mode(0o700).create(dir)
        }
        Err(e) => Err(e),
    }
}

/// When the app starts: remove the files left by servers of a run of the app
/// that is no longer running (after a crash). A running copy's stay.
pub fn sweep_left_over() {
    if let Some(root) = root() {
        sweep_in(&root);
    }
}

fn sweep_in(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let me = std::process::id();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let owner = name
            .to_str()
            .and_then(|n| n.split('-').next())
            .and_then(|p| p.parse::<u32>().ok());
        let running = owner.is_some_and(|pid| {
            // SAFETY: signal 0 only asks whether the process exists.
            pid == me
                || unsafe { libc::kill(pid as libc::pid_t, 0) } == 0
                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        });
        if !running {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn values_go_into_private_files_that_are_removed_with_the_server() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("mcp-secrets");
        let secret = ["tok", "en-", "value-1234"].concat();
        let (files, vars) =
            SecretFiles::write_in(&root, "srv", &[("API_TOKEN".into(), secret.clone())]).unwrap();
        assert_eq!(vars.len(), 1);
        assert_eq!(vars[0].0, "API_TOKEN_FILE");
        let path = PathBuf::from(&vars[0].1);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), secret);
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(files.dir()), 0o700);
        assert_eq!(mode(&root), 0o700);
        assert!(!vars.iter().any(|(_, v)| v.contains(&secret)));
        let dir = files.dir().to_path_buf();
        drop(files);
        assert!(!dir.exists() && !path.exists());
    }

    #[test]
    fn a_name_that_is_not_a_plain_file_name_is_refused() {
        let t = tempfile::tempdir().unwrap();
        for bad in ["../X", "A/B", "", ".hidden", "A B"] {
            let e = SecretFiles::write_in(t.path(), "srv", &[(bad.into(), "v".into())])
                .err()
                .unwrap();
            assert!(e.contains("cannot be given as a file"), "{e}");
        }
        // Nothing is left behind by a refused write.
        let left: Vec<_> = std::fs::read_dir(t.path()).unwrap().flatten().collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn a_link_in_place_of_the_folder_is_not_followed() {
        let t = tempfile::tempdir().unwrap();
        let elsewhere = t.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let root = t.path().join("mcp-secrets");
        std::os::unix::fs::symlink(&elsewhere, &root).unwrap();
        assert!(SecretFiles::write_in(&root, "srv", &[("A".into(), "v".into())]).is_err());
        assert!(std::fs::read_dir(&elsewhere).unwrap().next().is_none());
    }

    #[test]
    fn only_the_files_of_runs_that_ended_are_swept() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path();
        let mut ended = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let gone = ended.id();
        ended.wait().unwrap();
        let old = root.join(format!("{gone}-srv-abc"));
        let mine = root.join(format!("{}-srv-def", std::process::id()));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&mine).unwrap();
        sweep_in(root);
        assert!(!old.exists());
        assert!(mine.exists());
    }
}
