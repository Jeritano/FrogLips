//! The app's own staging folders.
//!
//! Whatever the app writes and later reads back, hands to a helper or
//! installs is staged here, never in a temporary folder: sandboxed commands
//! may write there, and they run as the same user, so a folder's mode does
//! not keep them out. There are two places:
//!
//! - [`Place::Private`], inside the app's state folder, which sandboxed
//!   commands can neither read nor write (screen captures, an update while it
//!   is unpacked, text handed to a helper);
//! - [`Place::Shown`], inside the app's data folder, which sandboxed commands
//!   can read but not write (settings a sandboxed formatter has to read).
//!
//! Each use gets a new folder of its own (mode 0700), removed when dropped.
//! Files in it are created new, never through a link, and read back only as
//! regular files.

use std::fs::File;
use std::io::{Error, ErrorKind, Read, Result, Seek, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use crate::agent::safe_io;

/// Which of the app's folders a stage is made in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Place {
    /// Sandboxed commands can neither read nor write it.
    Private,
    /// Sandboxed commands can read it but not write it.
    Shown,
}

/// The app's data folder, relative to home: a row the sandbox refuses to
/// write.
const APP_DATA_IN_HOME: &str = "Library/Application Support/com.joseph.froglips";
/// The folder stages are made in, inside the state and the data folder.
const STAGING: &str = "staging";

/// The state folder and the data folder of the home folder `home`.
fn bases_in(home: &Path) -> (PathBuf, PathBuf) {
    (
        home.join(crate::util::STATE_DIR_IN_HOME),
        home.join(APP_DATA_IN_HOME),
    )
}

/// The state folder and the data folder in use. Test builds keep both inside
/// the per-process test state folder, so the test suite never makes a folder
/// in a real profile.
fn bases() -> Option<(PathBuf, PathBuf)> {
    #[cfg(test)]
    {
        if let Some(home) = test_layout::home() {
            return Some(bases_in(&home));
        }
        let state = crate::util::app_state_dir().ok()?;
        let shown = state.join("app-data");
        Some((state, shown))
    }
    #[cfg(not(test))]
    {
        dirs::home_dir().map(|h| bases_in(&h))
    }
}

fn unknown_home() -> Error {
    Error::other("the home folder is unknown")
}

/// Where the stages of `place` are made (not created here).
fn staging_root(place: Place) -> Result<PathBuf> {
    let (state, data) = bases().ok_or_else(unknown_home)?;
    Ok(match place {
        Place::Private => state.join(STAGING),
        Place::Shown => data.join(STAGING),
    })
}

/// `dir` as a folder of this user's that only this user can open, made if
/// missing, named by where it really is. A link or anything else found in
/// its place is refused.
fn prepare(dir: &Path) -> Result<PathBuf> {
    let not_a_folder = || {
        Error::new(
            ErrorKind::InvalidInput,
            format!("{} is not a folder", dir.display()),
        )
    };
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(not_a_folder()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                std::fs::create_dir_all(parent)?;
            }
            match std::fs::DirBuilder::new().mode(0o700).create(dir) {
                Ok(()) => {}
                // Another thread made it first.
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        Err(e) => return Err(e),
    }
    let real = std::fs::canonicalize(dir)?;
    let m = std::fs::symlink_metadata(&real)?;
    // SAFETY: geteuid has no preconditions.
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } {
        return Err(not_a_folder());
    }
    if m.permissions().mode() & 0o077 != 0 {
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(real)
}

/// Where the folder `name` of the app's state folder is (not created here).
/// Sandboxed commands can neither read nor write it.
pub(crate) fn private_folder_path(name: &str) -> Result<PathBuf> {
    let (state, _) = bases().ok_or_else(unknown_home)?;
    Ok(state.join(name))
}

/// [`private_folder_path`], made if missing, private to this user.
pub(crate) fn private_folder(name: &str) -> Result<PathBuf> {
    prepare(&private_folder_path(name)?)
}

fn random_tag() -> Result<String> {
    let mut raw = [0u8; 16];
    getrandom::getrandom(&mut raw).map_err(|e| Error::other(e.to_string()))?;
    Ok(raw.iter().map(|b| format!("{b:02x}")).collect())
}

/// A folder of the app's own for one use, removed with everything in it
/// when dropped.
#[derive(Debug)]
pub(crate) struct Stage {
    path: PathBuf,
}

impl Stage {
    /// A new, empty folder in `place`. `kind` says what it is for.
    pub(crate) fn new(place: Place, kind: &str) -> Result<Stage> {
        Self::new_in(&staging_root(place)?, kind)
    }

    fn new_in(root: &Path, kind: &str) -> Result<Stage> {
        let root = prepare(root)?;
        // The owner's process id comes first, for the sweep at the next start.
        let path = root.join(format!("{}-{kind}-{}", std::process::id(), random_tag()?));
        // Fails if anything is there already, so nothing is ever reused.
        std::fs::DirBuilder::new().mode(0o700).create(&path)?;
        Ok(Stage { path })
    }

    /// Where it is, with no link in the path.
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// `rel` inside the stage: a relative path of plain names.
    fn inside(&self, rel: &Path) -> Result<PathBuf> {
        let plain = rel.components().all(|c| matches!(c, Component::Normal(_)));
        if !plain || rel.as_os_str().is_empty() {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "not a path inside the folder",
            ));
        }
        Ok(self.path.join(rel))
    }

    /// The folder `rel` inside the stage, made with any missing folders above
    /// it. Refused when a link stands anywhere in its path.
    pub(crate) fn dir(&self, rel: &Path) -> Result<PathBuf> {
        let path = self.inside(rel)?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&path)?;
        if std::fs::canonicalize(&path)? != path {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "refusing to follow a symlink in the app's own folder",
            ));
        }
        Ok(path)
    }

    /// A new file `rel` holding `bytes`, readable by this user only. An
    /// entry already there, or a link anywhere in its path, is refused.
    pub(crate) fn write(&self, rel: &Path, bytes: &[u8]) -> Result<PathBuf> {
        let path = self.inside(rel)?;
        let mut f = safe_io::open_write(&path, true, 0o600)?;
        f.write_all(bytes)?;
        Ok(path)
    }

    /// The regular file `rel`, opened for reading. A link anywhere in its
    /// path, a folder, a pipe or a device is refused.
    pub(crate) fn open(&self, rel: &Path) -> Result<File> {
        safe_io::open_read(&self.inside(rel)?)
    }

    /// The content of the regular file `rel` (see [`Self::open`]), read
    /// through one handle. More than `max` bytes is an error.
    pub(crate) fn read(&self, rel: &Path, max: usize) -> Result<Vec<u8>> {
        let mut buf = Vec::new();
        self.open(rel)?
            .take((max as u64).saturating_add(1))
            .read_to_end(&mut buf)?;
        if buf.len() > max {
            return Err(Error::new(ErrorKind::InvalidData, "the file is too large"));
        }
        Ok(buf)
    }
}

impl Stage {
    /// Leave the folder and what is in it in place for good, under a name
    /// the sweep at the next start does not take. Returns where it is now.
    pub(crate) fn keep(self) -> PathBuf {
        let mut this = std::mem::ManuallyDrop::new(self);
        let path = std::mem::take(&mut this.path);
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let kept = path.with_file_name(format!("{KEPT_PREFIX}{name}"));
        match std::fs::rename(&path, &kept) {
            Ok(()) => kept,
            Err(_) => path,
        }
    }
}

/// Start of the name of a stage that was kept (see [`Stage::keep`]).
const KEPT_PREFIX: &str = "kept-";

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A file with no name that holds `bytes`, open at its start. It is made in
/// the private place and its name removed at once, so it can be reached only
/// through the handle returned.
pub(crate) fn unnamed_file(bytes: &[u8]) -> Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let root = prepare(&staging_root(Place::Private)?)?;
    let path = root.join(format!("{}-text-{}", std::process::id(), random_tag()?));
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)?;
    std::fs::remove_file(&path)?;
    f.write_all(bytes)?;
    f.rewind()?;
    Ok(f)
}

/// Whether process `pid` is running.
fn running(pid: u32) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    pid == std::process::id()
        || unsafe { libc::kill(pid as libc::pid_t, 0) } == 0
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// The process id an entry named `<pid>-...` starts with.
fn owner_of(name: &std::ffi::OsStr) -> Option<u32> {
    name.to_str()?.split_once('-')?.0.parse().ok()
}

/// Remove the folders in `root` whose name starts with `prefix` and then
/// names a process that is no longer running. Other entries stay.
fn sweep_in(root: &Path, prefix: &str) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let owner = name
            .to_str()
            .and_then(|n| n.strip_prefix(prefix))
            .and_then(|rest| owner_of(std::ffi::OsStr::new(rest)));
        if owner.is_some_and(|pid| !running(pid)) {
            // Never through a link: a link is removed, not what it names.
            match std::fs::symlink_metadata(entry.path()) {
                Ok(m) if m.is_dir() => {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
                Ok(_) => {
                    let _ = std::fs::remove_file(entry.path());
                }
                Err(_) => {}
            }
        }
    }
}

/// Start of the name of a scratch folder made by [`scratch_in_temp`].
const SCRATCH_PREFIX: &str = "froglips-scratch-";

/// A new, empty scratch folder in the user's temporary folder for a
/// sandboxed helper to write its own temporary files in. Sandboxed commands
/// can write there too, so the app never reads, runs or trusts anything in
/// it; it is only made here and removed when dropped.
pub(crate) fn scratch_in_temp() -> Result<Scratch> {
    let temp = std::fs::canonicalize(std::env::temp_dir())?;
    let path = temp.join(format!(
        "{SCRATCH_PREFIX}{}-{}",
        std::process::id(),
        random_tag()?
    ));
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    Ok(Scratch { path })
}

/// See [`scratch_in_temp`].
#[derive(Debug)]
pub(crate) struct Scratch {
    path: PathBuf,
}

impl Scratch {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Removes a link found in its place, never what the link names.
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// When the app starts: remove what a run of the app that is no longer
/// running left behind (after a crash) in the staging folders and the
/// temporary folder. A running copy's folders stay.
pub fn sweep_left_over() {
    for place in [Place::Private, Place::Shown] {
        if let Ok(root) = staging_root(place) {
            sweep_in(&root, "");
        }
    }
    if let Ok(temp) = std::fs::canonicalize(std::env::temp_dir()) {
        sweep_in(&temp, SCRATCH_PREFIX);
        sweep_in(&temp, OLD_CAPTURE_PREFIX);
    }
}

/// Start of the name of the folder an earlier version captured the screen
/// in, inside the temporary folder (`<prefix><pid>-...`).
const OLD_CAPTURE_PREFIX: &str = "froglips-cu-";

/// While it lives, the process's `TMPDIR` names a folder of the app's own,
/// so code in this process that makes its files in the default temporary
/// folder makes them there. The earlier value returns when it is dropped.
/// One at a time: a second waits for the first to be dropped.
pub(crate) struct TempDirOverride {
    earlier: Option<std::ffi::OsString>,
    _one: parking_lot::MutexGuard<'static, ()>,
}

static TEMP_DIR_OVERRIDE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

impl TempDirOverride {
    pub(crate) fn set(dir: &Path) -> Self {
        let one = TEMP_DIR_OVERRIDE.lock();
        let earlier = std::env::var_os("TMPDIR");
        std::env::set_var("TMPDIR", dir);
        Self { earlier, _one: one }
    }
}

impl Drop for TempDirOverride {
    fn drop(&mut self) {
        match self.earlier.take() {
            Some(v) => std::env::set_var("TMPDIR", v),
            None => std::env::remove_var("TMPDIR"),
        }
    }
}

/// For tests that need the folders where a real home has them: a test
/// running alone in a child process with a throwaway home (see
/// [`crate::util::in_throwaway_home`]) names that home here.
#[cfg(test)]
pub(crate) mod test_layout {
    use std::path::{Path, PathBuf};

    static HOME: parking_lot::Mutex<Option<PathBuf>> = parking_lot::Mutex::new(None);

    pub(super) fn home() -> Option<PathBuf> {
        HOME.lock().clone()
    }

    /// Use the real layout inside `home` for the rest of this process.
    pub(crate) fn use_home(home: &Path) {
        *HOME.lock() = Some(home.to_path_buf());
    }

    /// Where the stages of each place are for the home folder `home`:
    /// private, then shown.
    pub(crate) fn roots_in(home: &Path) -> (PathBuf, PathBuf) {
        let (state, data) = super::bases_in(home);
        (state.join(super::STAGING), data.join(super::STAGING))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    fn temp_root() -> (tempfile::TempDir, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap().join("staging");
        (t, root)
    }

    #[test]
    fn a_stage_is_a_new_private_folder_removed_when_dropped() {
        let (_t, root) = temp_root();
        let stage = Stage::new_in(&root, "kind").unwrap();
        let path = stage.path().to_path_buf();
        assert_eq!(mode(&root), 0o700);
        assert_eq!(mode(&path), 0o700);
        assert_eq!(path.parent(), Some(root.as_path()));
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with(&format!("{}-kind-", std::process::id())));
        let other = Stage::new_in(&root, "kind").unwrap();
        assert_ne!(other.path(), path);
        stage.write(Path::new("a"), b"x").unwrap();
        drop(stage);
        assert!(!path.exists());
        assert!(other.path().exists());
    }

    #[test]
    fn a_root_opened_up_is_closed_again_and_a_link_in_its_place_is_refused() {
        let (t, root) = temp_root();
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _stage = Stage::new_in(&root, "kind").unwrap();
        assert_eq!(mode(&root), 0o700);

        let elsewhere = t.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let link = t.path().join("link");
        std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
        assert!(Stage::new_in(&link, "kind").is_err());
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);
    }

    #[test]
    fn files_are_made_new_and_never_through_a_link() {
        let (t, root) = temp_root();
        let stage = Stage::new_in(&root, "kind").unwrap();
        let target = t.path().join("target");
        std::fs::write(&target, "kept").unwrap();

        let made = stage.write(Path::new("a.txt"), b"one").unwrap();
        assert_eq!(mode(&made), 0o600);
        // A second write to the same name is refused, not an overwrite.
        assert!(stage.write(Path::new("a.txt"), b"two").is_err());
        assert_eq!(std::fs::read(&made).unwrap(), b"one");

        // A link where the file would go is not written through.
        std::os::unix::fs::symlink(&target, stage.path().join("b.txt")).unwrap();
        assert!(stage.write(Path::new("b.txt"), b"planted").is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "kept");

        // Nor is a link in the folder part of the path.
        let outside = t.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, stage.path().join("sub")).unwrap();
        assert!(stage.dir(Path::new("sub/deeper")).is_err());
        assert!(stage.write(Path::new("sub/c.txt"), b"planted").is_err());
        assert!(!outside.join("c.txt").exists());

        for bad in ["", "..", "../x", "/abs", "a/../b"] {
            assert!(stage.write(Path::new(bad), b"x").is_err(), "{bad:?}");
            assert!(stage.dir(Path::new(bad)).is_err(), "{bad:?}");
        }
        let sub = stage.dir(Path::new("x/y")).unwrap();
        assert_eq!(mode(&sub), 0o700);
        stage.write(Path::new("x/y/z"), b"deep").unwrap();
    }

    #[test]
    fn only_a_regular_file_is_read_back() {
        let (t, root) = temp_root();
        let stage = Stage::new_in(&root, "kind").unwrap();
        stage.write(Path::new("real"), b"content").unwrap();
        assert_eq!(stage.read(Path::new("real"), 64).unwrap(), b"content");
        assert!(stage.read(Path::new("real"), 3).is_err());

        let secret = t.path().join("secret");
        std::fs::write(&secret, "dummy-secret").unwrap();
        std::os::unix::fs::symlink(&secret, stage.path().join("link")).unwrap();
        assert!(stage.read(Path::new("link"), 64).is_err());

        std::fs::create_dir(stage.path().join("folder")).unwrap();
        assert!(stage.read(Path::new("folder"), 64).is_err());

        let fifo = std::ffi::CString::new(stage.path().join("pipe").to_str().unwrap()).unwrap();
        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        // Refused at once, without waiting for a writer.
        assert!(stage.read(Path::new("pipe"), 64).is_err());
    }

    #[test]
    fn an_unnamed_file_has_no_name_and_starts_at_its_beginning() {
        let mut f = unnamed_file(b"text").unwrap();
        assert_eq!(f.metadata().unwrap().nlink(), 0);
        let mut back = String::new();
        f.read_to_string(&mut back).unwrap();
        assert_eq!(back, "text");
    }

    #[test]
    fn the_sweep_removes_only_what_a_run_that_ended_left() {
        let (t, root) = temp_root();
        std::fs::create_dir(&root).unwrap();
        // A process id far above any that macOS hands out.
        let ended = root.join("2147483000-update-abc");
        let mine = root.join(format!("{}-format-abc", std::process::id()));
        let other = root.join("screenshots");
        for d in [&ended, &mine, &other] {
            std::fs::create_dir(d).unwrap();
            std::fs::write(d.join("f"), "x").unwrap();
        }
        // A link named like a stage is removed, not followed.
        let kept = t.path().join("kept");
        std::fs::create_dir(&kept).unwrap();
        std::fs::write(kept.join("f"), "x").unwrap();
        let link = root.join("2147483001-capture-abc");
        std::os::unix::fs::symlink(&kept, &link).unwrap();

        sweep_in(&root, "");
        assert!(!ended.exists());
        assert!(mine.exists() && other.exists());
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert!(kept.join("f").exists());

        // In a shared folder only names with the prefix are looked at.
        let shared = t.path().join("shared");
        std::fs::create_dir(&shared).unwrap();
        let scratch = shared.join(format!("{SCRATCH_PREFIX}2147483000-abc"));
        let foreign = shared.join("2147483000-something");
        std::fs::create_dir(&scratch).unwrap();
        std::fs::create_dir(&foreign).unwrap();
        sweep_in(&shared, SCRATCH_PREFIX);
        assert!(!scratch.exists());
        assert!(foreign.exists());
    }

    /// What must outlive the app (the only copy of something) is not removed
    /// when the stage is dropped, nor by the sweep at a later start.
    #[test]
    fn a_kept_stage_stays_through_the_sweep() {
        let (_t, root) = temp_root();
        let stage = Stage::new_in(&root, "update").unwrap();
        let was = stage.path().to_path_buf();
        stage.write(Path::new("only-copy"), b"x").unwrap();
        let kept = stage.keep();
        assert!(!was.exists());
        assert_eq!(kept.parent(), Some(root.as_path()));
        assert!(owner_of(kept.file_name().unwrap()).is_none(), "{kept:?}");
        sweep_in(&root, "");
        assert_eq!(std::fs::read(kept.join("only-copy")).unwrap(), b"x");
    }

    #[test]
    fn a_scratch_folder_is_private_and_removed_when_dropped() {
        let scratch = scratch_in_temp().unwrap();
        let path = scratch.path().to_path_buf();
        assert_eq!(mode(&path), 0o700);
        assert!(path.starts_with(std::fs::canonicalize(std::env::temp_dir()).unwrap()));
        std::fs::write(path.join("f"), "x").unwrap();
        drop(scratch);
        assert!(!path.exists());
    }

    /// The folders are where the sandbox's own rows put them: the private
    /// one inside a row no sandboxed command may read or write, the shown
    /// one inside a row none may write.
    #[test]
    fn the_places_are_inside_rows_the_sandbox_protects() {
        use crate::security_manifest::{path_under, ProtectedRows};
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home(Some(home));
        let (private, shown) = test_layout::roots_in(home);
        assert!(
            rows.sandbox_deny.iter().any(|r| path_under(&private, r)),
            "{private:?}"
        );
        assert!(
            rows.write.iter().any(|r| path_under(&shown, r)),
            "{shown:?}"
        );
        assert!(!rows.sandbox_deny.iter().any(|r| path_under(&shown, r)));
        let (state, _) = bases_in(home);
        assert!(rows
            .sandbox_deny
            .iter()
            .any(|r| path_under(&state.join("screenshots"), r)));
    }

    const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

    fn caged(profile: &str, script: &str, args: &[&Path]) -> Option<String> {
        if !Path::new(SANDBOX_EXEC).exists() {
            return None;
        }
        let out = std::process::Command::new(SANDBOX_EXEC)
            .arg("-p")
            .arg(profile)
            .args(["/bin/sh", "-c", script, "sh"])
            .args(args)
            .output()
            .ok()?;
        Some(format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        ))
    }

    /// With the real profile of a shell child for a dummy home: nothing in
    /// the private place can be read, listed, changed, replaced or added to
    /// (a capture, an update being unpacked), and what is in the shown place
    /// can be read but not changed. A folder in the temporary folder shaped
    /// like the ones used before stays open to the same child, which is why
    /// nothing is staged there.
    #[test]
    fn sandboxed_commands_cannot_reach_what_the_app_stages() {
        let dir = tempfile::Builder::new().prefix("fl").tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("h");
        let (private, shown) = test_layout::roots_in(&home);
        let (state, _) = bases_in(&home);

        let update = private.join("1-update-abc/tauri_updated_appXYZ/Contents/MacOS");
        let capture = private.join("1-capture-abc");
        let kept = state.join("screenshots");
        let settings = shown.join("1-format-abc/tree");
        let old_style = home
            .parent()
            .unwrap()
            .join("tauri_updated_appOLD/Contents/MacOS");
        for d in [&update, &capture, &kept, &settings, &old_style] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(update.join("app"), "genuine-program").unwrap();
        std::fs::write(capture.join("screen.png"), "screen-content").unwrap();
        std::fs::write(kept.join("shot.png"), "kept-screen-content").unwrap();
        std::fs::write(settings.join("rustfmt.toml"), "tab_spaces = 2\n").unwrap();
        std::fs::write(old_style.join("app"), "genuine-program").unwrap();
        std::fs::write(home.join("project.txt"), "project").unwrap();

        let script = r#"private="$1"; shown="$2"; state="$3"; old="$4"; home="$5"
cat "$private/1-update-abc/tauri_updated_appXYZ/Contents/MacOS/app" 2>/dev/null && echo "READ update"
cat "$private/1-capture-abc/screen.png" 2>/dev/null && echo "READ capture"
cat "$state/screenshots/shot.png" 2>/dev/null && echo "READ kept"
ls "$private" 2>/dev/null && echo "LISTED private"
ls "$state/screenshots" 2>/dev/null && echo "LISTED kept"
echo evil > "$private/1-update-abc/tauri_updated_appXYZ/Contents/MacOS/app" 2>/dev/null && echo "WROTE update"
echo evil > "$home/planted" 2>/dev/null
mv -f "$home/planted" "$private/1-update-abc/tauri_updated_appXYZ/Contents/MacOS/app" 2>/dev/null && echo "REPLACED update"
ln -s "$home/project.txt" "$private/1-capture-abc/link.png" 2>/dev/null && echo "LINKED capture"
echo evil > "$private/1-capture-abc/screen.png" 2>/dev/null && echo "WROTE capture"
mkdir "$private/2-update-new" 2>/dev/null && echo "ADDED private"
rm -r "$private/1-capture-abc" </dev/null 2>/dev/null && echo "REMOVED capture"
mv "$private" "$private.away" 2>/dev/null && echo "MOVED private"
cat "$shown/1-format-abc/tree/rustfmt.toml" && echo "OK read shown"
echo evil > "$shown/1-format-abc/tree/rustfmt.toml" 2>/dev/null && echo "WROTE shown"
ln -s "$home/project.txt" "$shown/1-format-abc/tree/.editorconfig" 2>/dev/null && echo "LINKED shown"
mkdir "$shown/1-format-abc/tree/src" 2>/dev/null && echo "ADDED shown"
mv "$shown/1-format-abc" "$shown/moved" 2>/dev/null && echo "MOVED shown"
echo evil > "$old/Contents/MacOS/app" && echo "OK old style is writable"
"#;
        let args = [
            private.as_path(),
            shown.as_path(),
            state.as_path(),
            old_style.parent().unwrap().parent().unwrap(),
            home.as_path(),
        ];
        let profile = crate::agent::shell::child_profile_for_tests(&home);
        let Some(out) = caged(&profile, script, &args) else {
            return;
        };
        for refused in [
            "READ", "LISTED", "WROTE", "REPLACED", "LINKED", "ADDED", "REMOVED", "MOVED",
        ] {
            assert!(!out.contains(refused), "{refused}: {out}");
        }
        for content in ["genuine-program", "screen-content"] {
            assert!(!out.contains(content), "{out}");
        }
        assert!(out.contains("OK read shown"), "{out}");
        assert!(out.contains("OK old style is writable"), "{out}");
        assert_eq!(
            std::fs::read_to_string(update.join("app")).unwrap(),
            "genuine-program"
        );
        assert_eq!(
            std::fs::read_to_string(capture.join("screen.png")).unwrap(),
            "screen-content"
        );
        assert_eq!(std::fs::read_dir(&private).unwrap().count(), 2);
        assert_eq!(
            std::fs::read_to_string(settings.join("rustfmt.toml")).unwrap(),
            "tab_spaces = 2\n"
        );

        // With no rules every step works: the probe is sound.
        std::fs::write(old_style.join("app"), "genuine-program").unwrap();
        let open = caged("(version 1)\n(allow default)\n", script, &args).unwrap();
        for done in [
            "READ update",
            "READ capture",
            "READ kept",
            "LISTED private",
            "LISTED kept",
            "WROTE update",
            "REPLACED update",
            "LINKED capture",
            "WROTE capture",
            "ADDED private",
            "REMOVED capture",
            "MOVED private",
            "WROTE shown",
            "LINKED shown",
            "ADDED shown",
            "MOVED shown",
        ] {
            assert!(open.contains(done), "{done}: {open}");
        }
    }

    /// Run alone in a child process: while the override lives, the default
    /// temporary folder of this process is the folder given, and a folder
    /// made the way the updater makes its own lands inside it.
    #[test]
    fn the_override_moves_the_default_temporary_folder() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "the_override_moves_the_default_temporary_folder",
        ) else {
            return;
        };
        test_layout::use_home(&home);
        let before = std::env::temp_dir();
        let stage = Stage::new(Place::Private, "update").unwrap();
        assert!(stage
            .path()
            .starts_with(home.join(".local-llm-app/staging")));
        {
            let _moved = TempDirOverride::set(stage.path());
            assert_eq!(std::env::temp_dir(), stage.path());
            let unpack = tempfile::Builder::new()
                .prefix("tauri_updated_app")
                .tempdir_in(std::env::temp_dir())
                .unwrap();
            assert!(unpack.path().starts_with(stage.path()));
        }
        assert_eq!(std::env::temp_dir(), before);
    }
}
