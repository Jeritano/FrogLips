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

/// The program `name` at a path that passes [`trusted`], or None.
pub fn find(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains('/') {
        return None;
    }
    let home = dirs::home_dir();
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
        .map(|d| d.join(name))
        .find(|p| trusted(p))
}

/// An executable file, owned by root or this user and writable by no one else,
/// that the agent sandbox cannot replace: both the path and the file it leads
/// to are in a folder this user cannot write, or are write-protected.
pub fn trusted(p: &Path) -> bool {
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
    let rows = crate::security_manifest::protected_rows();
    let guarded = |x: &Path| rows.blocks_write(x) || x.parent().is_some_and(|d| !writable_by_me(d));
    guarded(p) && guarded(&real)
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
