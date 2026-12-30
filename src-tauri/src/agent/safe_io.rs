//! File access for paths that already passed a path gate.
//!
//! The gates (`validate_for_read` / `validate_for_write`) return a canonical
//! path: no component is a symlink at check time. Everything here opens that
//! path in a way the kernel refuses if ANY component has become a symlink since
//! (macOS `O_NOFOLLOW_ANY`), so the object that is read, written, moved or
//! deleted is the one that was checked. Every agent tool that touches file
//! contents or the directory tree goes through this module.
//!
//! Callers must pass a canonical path. A path with a symlink in it (`/tmp/x`,
//! `/var/…`) is refused; canonicalize the parent first.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::File;
use std::io::{Error, ErrorKind, Read, Result, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

/// Open flag that refuses symlinks. On macOS it covers every path component and
/// must not be combined with `O_NOFOLLOW` (the kernel rejects the pair).
#[cfg(target_os = "macos")]
const NO_SYMLINKS: i32 = libc::O_NOFOLLOW_ANY;
#[cfg(not(target_os = "macos"))]
const NO_SYMLINKS: i32 = libc::O_NOFOLLOW;

/// Give the kernel's "too many levels of symbolic links" a message that says
/// what happened.
fn explain(e: Error) -> Error {
    if e.raw_os_error() == Some(libc::ELOOP) {
        return Error::new(
            ErrorKind::PermissionDenied,
            "refusing to follow a symlink: the path changed after it was checked",
        );
    }
    e
}

fn cstring(s: &OsStr) -> Result<CString> {
    CString::new(s.as_bytes()).map_err(|_| Error::new(ErrorKind::InvalidInput, "path contains NUL"))
}

/// Open a regular file for reading. Directories, pipes and devices are refused;
/// `O_NONBLOCK` keeps a pipe from hanging the open before that check runs.
pub(crate) fn open_read(path: &Path) -> Result<File> {
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(NO_SYMLINKS | libc::O_NONBLOCK)
        .open(path)
        .map_err(explain)?;
    if !f.metadata()?.is_file() {
        return Err(Error::new(ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(f)
}

/// Read a whole regular file. Stops at `max + 1` bytes, so a caller that
/// compares the length with its own cap sees "too big" without the whole file
/// being loaded.
pub(crate) fn read(path: &Path, max: usize) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    open_read(path)?
        .take((max as u64).saturating_add(1))
        .read_to_end(&mut buf)?;
    Ok(buf)
}

/// [`read`] on the blocking pool.
pub(crate) async fn read_async(path: &Path, max: usize) -> Result<Vec<u8>> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || read(&path, max))
        .await
        .map_err(Error::other)?
}

/// Open a file for writing. `must_be_new` refuses an existing file; otherwise
/// the file is created or truncated. `mode` applies to a newly created file.
pub(crate) fn open_write(path: &Path, must_be_new: bool, mode: u32) -> Result<File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true)
        .mode(mode)
        .custom_flags(NO_SYMLINKS | libc::O_NONBLOCK);
    if must_be_new {
        opts.create_new(true);
    } else {
        opts.create(true).truncate(true);
    }
    let f = opts.open(path).map_err(explain)?;
    if !f.metadata()?.is_file() {
        return Err(Error::new(ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(f)
}

/// Write `bytes` and flush them to disk. A failing flush is an error, so a
/// caller never reports success for bytes that did not land.
pub(crate) fn write(path: &Path, bytes: &[u8], must_be_new: bool, mode: u32) -> Result<()> {
    let mut f = open_write(path, must_be_new, mode)?;
    f.write_all(bytes)?;
    f.sync_all()
}

/// Create the new file `path` holding `bytes` with exactly the permission bits
/// `mode & 0o777` (the umask does not apply), handed to the drive but not
/// flushed from its cache: one of a batch that [`flush_batch`] makes durable.
/// The file is removed again when a step after creating it fails.
pub(crate) fn write_new_in_batch(path: &Path, bytes: &[u8], mode: u32) -> Result<File> {
    // Owner-only while it is filled, so it is never wider than `mode`.
    let mut f = open_write(path, true, 0o600)?;
    let mut fill = || -> Result<()> {
        f.write_all(bytes)?;
        let fd = f.as_raw_fd();
        // SAFETY: `fd` is an open file descriptor for the duration of the call.
        if unsafe { libc::fchmod(fd, (mode & 0o777) as libc::mode_t) } != 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: as above.
        if unsafe { libc::fsync(fd) } != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    };
    if let Err(e) = fill() {
        let _ = Entry::open(path).and_then(|e| e.remove_file());
        return Err(e);
    }
    Ok(f)
}

/// [`write_new_in_batch`] for one file, flushed to disk.
pub(crate) fn write_new_exact(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let f = write_new_in_batch(path, bytes, mode)?;
    if let Err(e) = flush_batch(&f) {
        let _ = Entry::open(path).and_then(|e| e.remove_file());
        return Err(e);
    }
    Ok(())
}

/// Make every file of a batch durable: a full flush (`F_FULLFSYNC` on macOS)
/// through the last one written empties the drive cache for all of them.
pub(crate) fn flush_batch(last: &File) -> Result<()> {
    last.sync_all()
}

/// What an entry is, read without following a symlink.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Meta {
    pub kind: Kind,
    pub size: u64,
    /// Permission bits (`0o777`).
    pub mode: u32,
    /// Device and inode: the same pair is the same file, under any name.
    pub id: (u64, u64),
}

fn stat_at(dir: RawFd, name: &CStr) -> Result<Meta> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `name` is NUL-terminated and `st` is a valid out-pointer.
    let rc = unsafe {
        libc::fstatat(
            dir,
            name.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 {
        return Err(Error::last_os_error());
    }
    // SAFETY: fstatat succeeded, so `st` is initialized.
    let st = unsafe { st.assume_init() };
    let kind = match st.st_mode & libc::S_IFMT {
        libc::S_IFREG => Kind::File,
        libc::S_IFDIR => Kind::Dir,
        libc::S_IFLNK => Kind::Symlink,
        _ => Kind::Other,
    };
    Ok(Meta {
        kind,
        size: st.st_size.max(0) as u64,
        mode: u32::from(st.st_mode) & 0o777,
        #[allow(clippy::unnecessary_cast)]
        id: (st.st_dev as u64, st.st_ino as u64),
    })
}

fn open_dir_at(dir: RawFd, name: &CStr) -> Result<OwnedFd> {
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `name` is NUL-terminated.
    let fd = unsafe { libc::openat(dir, name.as_ptr(), flags) };
    if fd < 0 {
        return Err(explain(Error::last_os_error()));
    }
    // SAFETY: `openat` just opened `fd`, and nothing else has it.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn unlink_at(dir: RawFd, name: &CStr, flags: i32) -> Result<()> {
    // SAFETY: `name` is NUL-terminated.
    if unsafe { libc::unlinkat(dir, name.as_ptr(), flags) } != 0 {
        return Err(Error::last_os_error());
    }
    Ok(())
}

/// An open directory. Operations on its entries stay inside this directory even
/// if the path that led to it is swapped afterwards.
pub(crate) struct Dir(OwnedFd);

impl Dir {
    pub(crate) fn open(path: &Path) -> Result<Dir> {
        let f = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(NO_SYMLINKS | libc::O_DIRECTORY)
            .open(path)
            .map_err(explain)?;
        Ok(Dir(f.into()))
    }

    /// Up to `limit` entry names, without `.` and `..`.
    pub(crate) fn names(&self, limit: usize) -> Result<Vec<OsString>> {
        // readdir owns the descriptor it is given and moves its offset, so hand
        // it a fresh one.
        let own = open_dir_at(self.0.as_raw_fd(), c".")?;
        // SAFETY: `own` is an open directory fd; on success the DIR owns it.
        let d = unsafe { libc::fdopendir(own.as_raw_fd()) };
        if d.is_null() {
            return Err(Error::last_os_error());
        }
        std::mem::forget(own);
        let mut out = Vec::new();
        while out.len() < limit {
            // SAFETY: `d` is a live DIR used only by this thread; `d_name` is
            // NUL-terminated and copied before the next readdir call.
            let name = unsafe {
                let ent = libc::readdir(d);
                if ent.is_null() {
                    break;
                }
                CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes().to_vec()
            };
            if name != b"." && name != b".." {
                out.push(OsString::from_vec(name));
            }
        }
        // SAFETY: `d` came from fdopendir and is closed exactly once.
        unsafe { libc::closedir(d) };
        Ok(out)
    }

    pub(crate) fn meta(&self, name: &OsStr) -> Result<Meta> {
        stat_at(self.0.as_raw_fd(), &cstring(name)?)
    }
}

/// Make the folder `path` and every missing folder on the way to it, each one
/// inside its open parent, so none is made through a link that appears on the
/// way. `Ok(false)` when the folder was already there.
pub(crate) fn make_dirs(path: &Path) -> Result<bool> {
    let mut missing = Vec::new();
    for dir in path.ancestors() {
        match std::fs::symlink_metadata(dir) {
            Ok(m) if m.is_dir() => break,
            Ok(m) if m.is_symlink() => return Err(explain(Error::from_raw_os_error(libc::ELOOP))),
            Ok(_) => {
                return Err(Error::new(
                    ErrorKind::InvalidInput,
                    format!("{} is not a folder", dir.display()),
                ))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => missing.push(dir),
            Err(e) => return Err(e),
        }
    }
    for dir in missing.iter().rev() {
        Entry::open(dir)?.make_dir()?;
    }
    Ok(!missing.is_empty())
}

/// One directory entry, addressed through its open parent directory.
pub(crate) struct Entry {
    parent: Dir,
    name: CString,
}

impl Entry {
    pub(crate) fn open(path: &Path) -> Result<Entry> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Err(Error::new(ErrorKind::InvalidInput, "path has no file name"));
        };
        Ok(Entry {
            parent: Dir::open(parent)?,
            name: cstring(name)?,
        })
    }

    fn dir(&self) -> RawFd {
        self.parent.0.as_raw_fd()
    }

    pub(crate) fn meta(&self) -> Result<Meta> {
        stat_at(self.dir(), &self.name)
    }

    /// Create a directory here. `Ok(false)` when a directory already exists.
    pub(crate) fn make_dir(&self) -> Result<bool> {
        // SAFETY: `name` is NUL-terminated.
        if unsafe { libc::mkdirat(self.dir(), self.name.as_ptr(), 0o777) } == 0 {
            return Ok(true);
        }
        let e = Error::last_os_error();
        if e.kind() == ErrorKind::AlreadyExists && self.meta()?.kind == Kind::Dir {
            return Ok(false);
        }
        Err(e)
    }

    pub(crate) fn remove_file(&self) -> Result<()> {
        unlink_at(self.dir(), &self.name, 0)
    }

    /// Set the permission bits of this entry; a symlink here is never followed.
    pub(crate) fn set_mode(&self, mode: u32) -> Result<()> {
        // SAFETY: `name` is NUL-terminated.
        let rc = unsafe {
            libc::fchmodat(
                self.dir(),
                self.name.as_ptr(),
                (mode & 0o7777) as libc::mode_t,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    pub(crate) fn remove_empty_dir(&self) -> Result<()> {
        unlink_at(self.dir(), &self.name, libc::AT_REMOVEDIR)
    }

    /// Delete a directory and everything in it. Symlinks inside are removed,
    /// never followed.
    pub(crate) fn remove_tree(&self) -> Result<()> {
        remove_tree_at(self.dir(), &self.name)
    }

    /// Move this entry to `to`. Without `replace`, an existing destination is
    /// an error decided by the kernel, not by an earlier check.
    pub(crate) fn rename_to(&self, to: &Entry, replace: bool) -> Result<()> {
        #[cfg(target_os = "macos")]
        if !replace {
            // SAFETY: both names are NUL-terminated and both fds are open.
            let rc = unsafe {
                libc::renameatx_np(
                    self.dir(),
                    self.name.as_ptr(),
                    to.dir(),
                    to.name.as_ptr(),
                    libc::RENAME_EXCL,
                )
            };
            if rc == 0 {
                return Ok(());
            }
            let e = Error::last_os_error();
            // Some network and FAT volumes have no exclusive rename.
            if !matches!(e.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EINVAL)) {
                return Err(e);
            }
        }
        if !replace && to.meta().is_ok() {
            return Err(Error::from(ErrorKind::AlreadyExists));
        }
        // SAFETY: as above.
        let rc =
            unsafe { libc::renameat(self.dir(), self.name.as_ptr(), to.dir(), to.name.as_ptr()) };
        if rc != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }
}

fn remove_tree_at(parent: RawFd, name: &CStr) -> Result<()> {
    let dir = Dir(open_dir_at(parent, name)?);
    let fd = dir.0.as_raw_fd();
    for child in dir.names(usize::MAX)? {
        let child = cstring(&child)?;
        match stat_at(fd, &child) {
            Ok(m) if m.kind == Kind::Dir => remove_tree_at(fd, &child)?,
            Ok(_) => unlink_at(fd, &child, 0)?,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    unlink_at(parent, name, libc::AT_REMOVEDIR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    /// Temp dir with a symlink-free path (`/var` is a symlink on macOS).
    fn tmp() -> (tempfile::TempDir, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let p = std::fs::canonicalize(t.path()).unwrap();
        (t, p)
    }

    /// `checked/…` is what a gate approved; the returned layout then has
    /// `checked` swapped for a symlink to `outside`.
    fn swapped_parent() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let (t, root) = tmp();
        let outside = root.join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("f.txt"), b"outside").unwrap();
        std::fs::create_dir(outside.join("d")).unwrap();
        std::fs::write(outside.join("d/keep.txt"), b"keep").unwrap();
        symlink(&outside, root.join("checked")).unwrap();
        (t, root.join("checked"), outside)
    }

    #[test]
    fn normal_paths_read_write_and_list() {
        let (_t, root) = tmp();
        let f = root.join("a.txt");
        write(&f, b"hello", true, 0o600).unwrap();
        assert_eq!(read(&f, 100).unwrap(), b"hello");
        assert_eq!(read(&f, 2).unwrap().len(), 3, "stops one past the cap");
        write(&f, b"hi", false, 0o600).unwrap();
        assert_eq!(read(&f, 100).unwrap(), b"hi");
        assert!(write(&f, b"x", true, 0o600).is_err(), "must_be_new");
        std::fs::create_dir(root.join("sub")).unwrap();
        symlink(&f, root.join("ln")).unwrap();
        let d = Dir::open(&root).unwrap();
        let mut names = d.names(10).unwrap();
        names.sort();
        assert_eq!(names, ["a.txt", "ln", "sub"]);
        assert_eq!(d.names(1).unwrap().len(), 1);
        assert_eq!(d.meta(OsStr::new("a.txt")).unwrap().kind, Kind::File);
        assert_eq!(d.meta(OsStr::new("a.txt")).unwrap().size, 2);
        assert_eq!(d.meta(OsStr::new("sub")).unwrap().kind, Kind::Dir);
        assert_eq!(d.meta(OsStr::new("ln")).unwrap().kind, Kind::Symlink);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_swapped_parent_is_refused_by_every_operation() {
        let (_t, checked, outside) = swapped_parent();
        let f = checked.join("f.txt");
        assert!(open_read(&f).is_err());
        assert!(read(&f, 100).is_err());
        assert!(write(&f, b"x", false, 0o600).is_err());
        assert!(write(&checked.join("new.txt"), b"x", true, 0o600).is_err());
        assert!(Dir::open(&checked).is_err());
        for leaf in ["f.txt", "d", "new"] {
            assert!(Entry::open(&checked.join(leaf)).is_err(), "{leaf}");
        }
        assert_eq!(std::fs::read(outside.join("f.txt")).unwrap(), b"outside");
        assert!(outside.join("d/keep.txt").exists());
        assert!(!outside.join("new.txt").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_open_entry_ignores_a_later_parent_swap() {
        let (_t, root) = tmp();
        let (real, outside) = (root.join("real"), root.join("outside"));
        for d in [&real, &outside] {
            std::fs::create_dir(d).unwrap();
            std::fs::write(d.join("f.txt"), d.to_string_lossy().as_bytes()).unwrap();
        }
        let entry = Entry::open(&real.join("f.txt")).unwrap();
        std::fs::rename(&real, root.join("moved")).unwrap();
        symlink(&outside, &real).unwrap();
        entry.remove_file().unwrap();
        assert!(outside.join("f.txt").exists(), "swap target untouched");
        assert!(!root.join("moved/f.txt").exists());
    }

    #[test]
    fn a_symlink_leaf_is_refused() {
        let (_t, root) = tmp();
        let target = root.join("target.txt");
        std::fs::write(&target, b"t").unwrap();
        let ln = root.join("ln.txt");
        symlink(&target, &ln).unwrap();
        let err = open_read(&ln).unwrap_err().to_string();
        assert!(err.contains("symlink"), "{err}");
        assert!(write(&ln, b"x", false, 0o600).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"t");
    }

    #[test]
    fn only_regular_files_open() {
        let (_t, root) = tmp();
        assert!(open_read(&root).is_err(), "directory");
        let fifo = root.join("pipe");
        let c = cstring(fifo.as_os_str()).unwrap();
        // SAFETY: `c` is NUL-terminated.
        let made = unsafe { libc::mkfifo(c.as_ptr(), 0o600) };
        assert_eq!(made, 0);
        assert!(open_read(&fifo).is_err(), "pipe must not block or open");
    }

    #[test]
    fn rename_and_make_dir_semantics() {
        let (_t, root) = tmp();
        let e = |n: &str| Entry::open(&root.join(n)).unwrap();
        std::fs::write(root.join("a"), b"a").unwrap();
        std::fs::write(root.join("b"), b"b").unwrap();
        assert!(e("a").rename_to(&e("b"), false).is_err(), "no clobber");
        assert_eq!(std::fs::read(root.join("b")).unwrap(), b"b");
        e("a").rename_to(&e("b"), true).unwrap();
        assert_eq!(std::fs::read(root.join("b")).unwrap(), b"a");
        e("b").rename_to(&e("c"), false).unwrap();
        assert!(root.join("c").exists());
        assert!(e("d").make_dir().unwrap());
        assert!(!e("d").make_dir().unwrap(), "already there");
        assert!(e("c").make_dir().is_err(), "a file is in the way");
    }

    #[test]
    fn remove_tree_deletes_links_without_following_them() {
        let (_t, root) = tmp();
        let keep = root.join("keep");
        std::fs::create_dir(&keep).unwrap();
        std::fs::write(keep.join("k"), b"k").unwrap();
        let tree = root.join("tree");
        std::fs::create_dir_all(tree.join("x/y")).unwrap();
        std::fs::write(tree.join("x/y/f"), b"f").unwrap();
        symlink(&keep, tree.join("x/ln")).unwrap();
        Entry::open(&tree).unwrap().remove_tree().unwrap();
        assert!(!tree.exists());
        assert!(keep.join("k").exists());
    }
}
