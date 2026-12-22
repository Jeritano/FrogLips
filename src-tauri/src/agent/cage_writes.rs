//! Where sandboxed children may write. Every write is refused except in the
//! workspace, the command's own and the system's temporary folders, the
//! devices programs write to, the manifest's tool caches and the folders the
//! person added under Agent settings. The protected-path rules that follow in
//! the profile still refuse their rows inside any of these.

use std::path::{Path, PathBuf};

use crate::security_manifest::{cage_write_refusal, path_under, ProtectedRows};

use super::shell::{sbpl_quote, sbpl_regex_any_case, sbpl_regex_path};

/// Devices programs write to: the null and random devices, the controlling
/// terminal (a caged child has none) and its own open descriptors. Other
/// terminals stay refused, since text written there reaches the person's
/// own sessions.
const DEVICES: &[&str] = &[
    "/dev/null",
    "/dev/zero",
    "/dev/tty",
    "/dev/random",
    "/dev/urandom",
    "/dev/dtracehelper",
];
const DEVICE_FOLDERS: &[&str] = &["/dev/fd"];

/// The folders the person added under Agent settings, as stored.
static GRANTS: parking_lot::Mutex<Vec<PathBuf>> = parking_lot::Mutex::new(Vec::new());

/// Replace the folders in force (at start and after each change in Settings).
pub fn set_granted(folders: &[String]) {
    *GRANTS.lock() = folders.iter().map(PathBuf::from).collect();
}

/// The folders in force, as stored.
pub fn granted() -> Vec<PathBuf> {
    GRANTS.lock().clone()
}

/// A folder the person added, with the reason commands may not write there
/// now (it became protected, or a system or shared folder).
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct WriteFolder {
    pub path: String,
    pub refused: Option<String>,
}

/// The folders the person added, each checked as it is now.
pub fn write_folders() -> Vec<WriteFolder> {
    let home = dirs::home_dir();
    let rows = crate::security_manifest::protected_rows();
    granted()
        .into_iter()
        .map(|p| WriteFolder {
            refused: cage_write_refusal(&p, home.as_deref(), &rows, false),
            path: p.to_string_lossy().into_owned(),
        })
        .collect()
}

/// The folder at `picked` (where it really is) when commands may write
/// there, else why not.
pub fn checked_write_folder(picked: &Path) -> Result<PathBuf, String> {
    let real = std::fs::canonicalize(picked)
        .map_err(|e| format!("{} can't be opened: {e}", picked.display()))?;
    if !real.is_dir() {
        return Err(format!("{} is not a folder", real.display()));
    }
    let home = dirs::home_dir();
    let rows = crate::security_manifest::protected_rows();
    match cage_write_refusal(&real, home.as_deref(), &rows, false) {
        Some(why) => Err(format!(
            "Commands can't be allowed to write in {}: {why}.",
            real.display()
        )),
        None => Ok(real),
    }
}

/// Store `folders` in the settings and put them in force.
fn save_folders(change: impl FnOnce(&mut Vec<String>)) -> Result<Vec<WriteFolder>, String> {
    let _guard = crate::settings::lock_for_update();
    let mut s = crate::settings::load_for_update().map_err(|e| e.to_string())?;
    let mut folders = s.agent_write_folders.take().unwrap_or_default();
    change(&mut folders);
    s.agent_write_folders = (!folders.is_empty()).then(|| folders.clone());
    crate::settings::save(&s).map_err(|e| e.to_string())?;
    set_granted(&folders);
    Ok(write_folders())
}

/// Add a folder the person picked in the native folder picker.
pub fn add_write_folder(picked: &Path) -> Result<Vec<WriteFolder>, String> {
    let real = checked_write_folder(picked)?;
    let text = real.to_string_lossy().into_owned();
    save_folders(|f| {
        if !f.contains(&text) {
            f.push(text);
        }
    })
}

/// Remove a folder; removing one that is not there changes nothing.
pub fn remove_write_folder(path: &str) -> Result<Vec<WriteFolder>, String> {
    save_folders(|f| f.retain(|p| p != path))
}

/// What the workspace adds to the places a child may write.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Workspace {
    /// Nothing, with the reason when a workspace was chosen.
    None(Option<String>),
    /// The chosen folder.
    Folder(PathBuf),
    /// No folder chosen (or home chosen): home as spelled and where it really
    /// is (`homes`), without its settings area (hidden entries, `~/Library`
    /// apart from iCloud Drive and cloud storage, and `settings`, the folders
    /// the XDG variables move settings to), as the file tools use it.
    HomeWide {
        homes: Vec<PathBuf>,
        settings: Vec<PathBuf>,
    },
}

/// Every place a child may write.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct WriteScope {
    pub workspace: Workspace,
    pub temps: Vec<PathBuf>,
    pub caches: Vec<(PathBuf, bool)>,
    pub grants: Vec<PathBuf>,
}

/// The temporary folders tools use whatever `TMPDIR` says: `/tmp`,
/// `/var/tmp` and this user's temporary and cache folders (the cache folder
/// holds compilers' module caches).
pub(crate) fn system_temps() -> Vec<PathBuf> {
    let mut out = vec![
        PathBuf::from("/private/tmp"),
        PathBuf::from("/private/var/tmp"),
    ];
    for name in [
        libc::_CS_DARWIN_USER_TEMP_DIR,
        libc::_CS_DARWIN_USER_CACHE_DIR,
    ] {
        if let Some(p) = confstr_path(name).and_then(|p| std::fs::canonicalize(p).ok()) {
            if !out.contains(&p) {
                out.push(p);
            }
        }
    }
    out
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

/// `home` as spelled and where it really is.
fn home_spellings(home: &Path) -> Vec<PathBuf> {
    let mut v = vec![home.to_path_buf()];
    if let Ok(real) = std::fs::canonicalize(home) {
        if real != home {
            v.push(real);
        }
    }
    v
}

impl WriteScope {
    /// The places for a child started now in `home` with protected rows
    /// `rows`, whose own temporary folder is `own`.
    pub(crate) fn current(home: Option<&Path>, rows: &ProtectedRows, own: Option<&Path>) -> Self {
        let homes: Vec<PathBuf> = home.map(home_spellings).unwrap_or_default();
        let home_wide = || Workspace::HomeWide {
            homes: homes.clone(),
            settings: rows.settings_areas.clone(),
        };
        let workspace = match super::workspace::chosen_root() {
            Err(unavailable) => Workspace::None(Some(unavailable)),
            Ok(None) if homes.is_empty() => Workspace::None(None),
            Ok(None) => home_wide(),
            Ok(Some(root)) if homes.iter().any(|h| path_under(h, &root)) => home_wide(),
            Ok(Some(root)) => match cage_write_refusal(&root, home, rows, true) {
                Some(why) => Workspace::None(Some(why)),
                None => Workspace::Folder(root),
            },
        };
        let mut temps: Vec<PathBuf> = own.map(Path::to_path_buf).into_iter().collect();
        temps.extend(system_temps());
        let caches = homes
            .iter()
            .flat_map(|h| crate::security_manifest::tool_cache_places(h, rows))
            .collect();
        let grants = granted()
            .into_iter()
            .filter(|g| cage_write_refusal(g, home, rows, false).is_none())
            .collect();
        WriteScope {
            workspace,
            temps,
            caches,
            grants,
        }
    }

    /// The Seatbelt rules: refuse every write, then allow these places. Rules
    /// that come later in the profile (protected rows, named pipes and
    /// sockets) still refuse what they name inside them.
    pub(crate) fn rules(&self) -> String {
        let mut r = String::from("(deny file-write*)\n");
        if let Workspace::HomeWide { homes, settings } = &self.workspace {
            r.push_str(&home_wide_rules(homes, settings));
        }
        let mut items: Vec<String> = DEVICES
            .iter()
            .map(|d| format!("(literal {})", sbpl_quote(d)))
            .collect();
        let sub = |p: &Path| format!("(subpath {})", sbpl_quote(&p.to_string_lossy()));
        items.extend(DEVICE_FOLDERS.iter().map(|d| sub(Path::new(d))));
        items.extend(self.temps.iter().map(|p| sub(p)));
        if let Workspace::Folder(p) = &self.workspace {
            items.push(sub(p));
        }
        items.extend(self.grants.iter().map(|p| sub(p)));
        for (p, file) in &self.caches {
            items.push(match file {
                true => format!("(literal {})", sbpl_quote(&p.to_string_lossy())),
                false => sub(p),
            });
        }
        r.push_str("(allow file-write*\n");
        for it in items {
            r.push_str(&format!("  {it}\n"));
        }
        r.push_str(")\n");
        r
    }

    /// Whether a write to `p` falls in one of the places, before the
    /// protected rows (for the note on a refused write).
    fn allows(&self, p: &Path) -> bool {
        let workspace = match &self.workspace {
            Workspace::None(_) => false,
            Workspace::Folder(w) => path_under(p, w),
            Workspace::HomeWide { homes, settings } => homes
                .iter()
                .any(|h| path_under(p, h) && !super::fs::in_settings_area_with(p, h, settings)),
        };
        workspace
            || DEVICES.iter().any(|d| p == Path::new(d))
            || DEVICE_FOLDERS.iter().any(|d| path_under(p, Path::new(d)))
            || self.temps.iter().any(|t| path_under(p, t))
            || self.grants.iter().any(|g| path_under(p, g))
            || self.caches.iter().any(|(c, file)| match file {
                true => p == c,
                false => path_under(p, c),
            })
    }
}

/// Allow writing in `homes`, then refuse their settings area again,
/// `settings` included.
fn home_wide_rules(homes: &[PathBuf], settings: &[PathBuf]) -> String {
    let library = sbpl_regex_any_case("Library");
    let kept = format!(
        "({}|{})",
        sbpl_regex_any_case("Mobile Documents"),
        sbpl_regex_any_case("CloudStorage")
    );
    let mut r = String::new();
    for h in homes {
        let parts: Vec<String> = h
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect();
        let base = sbpl_regex_path(&parts);
        r.push_str(&format!(
            "(allow file-write* (subpath {}))\n",
            sbpl_quote(&h.to_string_lossy())
        ));
        r.push_str(&format!(
            "(deny file-write*\n  (regex #\"{base}/\\.\")\n  (require-all (regex \
             #\"{base}/{library}(/|$)\") (require-not (regex #\"{base}/{library}/{kept}(/|$)\"))))\n"
        ));
    }
    for s in settings {
        r.push_str(&format!(
            "(deny file-write* (subpath {}))\n",
            sbpl_quote(&s.to_string_lossy())
        ));
    }
    r
}

/* ── The note on a refused write ────────────────────────────────────────── */

/// Where the person adds a folder.
pub(crate) const GRANT_PLACE: &str = "Agent settings > Folders commands may write to";

/// Programs the profile never lets a command start, with what the person
/// is told when one is refused.
const REFUSED_PROGRAMS: &[(&[&str], &str)] = &[
    (&["/usr/bin/hdiutil", "/usr/sbin/diskutil"], MOUNT_NOTE),
    (
        &[
            "/usr/bin/osascript",
            "/usr/bin/automator",
            "/usr/bin/shortcuts",
        ],
        "the sandbox refuses running AppleScript, Automator workflows and Shortcuts from \
         commands. Use the AppleScript tool, or run it in your own terminal.",
    ),
    (
        &["/usr/bin/crontab", "/usr/bin/at", "/usr/bin/batch"],
        "the sandbox refuses scheduling jobs. Schedule them in your own terminal.",
    ),
];

const MOUNT_NOTE: &str = "the sandbox refuses attaching, mounting, unmounting and ejecting \
     disks, images and network shares. Do it in your own terminal.";

/// Words in a line of output that report a refused mount, unmount or disk
/// service, as `hdiutil` and `diskutil` print them, and how the lines of
/// `mount`, `umount` and the `mount_*` programs start.
const MOUNT_REFUSALS: &[&str] = &[
    "unable to use the diskmanagement framework",
    "attach failed",
    "detach failed",
    "unmount failed",
    "eject failed",
    "failed to mount",
    "no mountable file systems",
];
const MOUNT_PROGRAMS: &[&str] = &["mount:", "umount:", "mount_"];
/// How a line of those programs reads when the file-system extension service
/// they need is out of reach.
const MOUNT_SERVICE_REFUSALS: &[&str] = &[
    "unable to invoke task",
    "communicate with a helper application",
];

/// Whether lowercased `low`, one line of output, reports a refusal.
fn reports_refusal(low: &str) -> bool {
    low.contains("operation not permitted")
        || low.contains("permission denied")
        || low.contains("eperm")
        || low.contains("unable to use the diskmanagement framework")
}

/// What the lines of `stderr` report as refused: absolute paths of refused
/// writes (at most a few, in order), the notes for refused programs, and
/// whether a mount or disk service was refused.
fn refusals(stderr: &str) -> (Vec<PathBuf>, Vec<&'static str>, bool) {
    static PATH: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(r#"(?:^|[\s'"`‘“(=:])(/[^\s'"`’”(),:;]+)"#).expect("valid pattern")
    });
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut programs: Vec<&'static str> = Vec::new();
    let mut mount = false;
    for line in stderr.lines() {
        let low = line.to_ascii_lowercase();
        let start = low.trim_start();
        if MOUNT_PROGRAMS.iter().any(|w| start.starts_with(w))
            && MOUNT_SERVICE_REFUSALS.iter().any(|w| low.contains(w))
        {
            mount = true;
            continue;
        }
        if !reports_refusal(&low) {
            continue;
        }
        let found: Vec<PathBuf> = PATH
            .captures_iter(line)
            .map(|c| PathBuf::from(c[1].trim_end_matches(['.', ']', '}', '>'])))
            .collect();
        // A program the profile refuses to start, not a write.
        let refused = REFUSED_PROGRAMS.iter().find(|(names, _)| {
            found
                .iter()
                .any(|p| names.iter().any(|n| p == Path::new(n)))
        });
        if let Some((_, note)) = refused {
            if *note == MOUNT_NOTE {
                mount = true;
            } else if !programs.contains(note) {
                programs.push(note);
            }
            continue;
        }
        if MOUNT_REFUSALS.iter().any(|w| low.contains(w))
            || MOUNT_PROGRAMS.iter().any(|w| start.starts_with(w))
        {
            mount = true;
            continue;
        }
        if !low.contains("operation not permitted") && !low.contains("eperm") {
            continue;
        }
        for p in found {
            if !paths.contains(&p) && paths.len() < 3 {
                paths.push(p);
            }
        }
    }
    (paths, programs, mount)
}

/// The nearest folder at or above `p` that exists.
fn existing_folder(p: &Path) -> Option<PathBuf> {
    p.ancestors()
        .find(|a| std::fs::metadata(a).is_ok_and(|m| m.is_dir()))
        .map(Path::to_path_buf)
}

/// What to tell about a refused write to `p`, or None when the places allow
/// it (the refusal was for something else).
fn explain(
    p: &Path,
    scope: &WriteScope,
    home: Option<&Path>,
    rows: &ProtectedRows,
) -> Option<String> {
    let shown = p.display();
    if rows.cage_blocks_write(p) {
        return Some(format!(
            "{shown} is protected: programs outside the sandbox later run or load it, so \
             commands never change it. Make this change in your own terminal."
        ));
    }
    if scope.allows(p) {
        return None;
    }
    let folder = existing_folder(p)?;
    Some(match cage_write_refusal(&folder, home, rows, false) {
        None => format!(
            "commands write only in the workspace, temporary folders, package caches and the \
             folders you added, so writing {shown} was refused. To allow it, add {} under \
             {GRANT_PLACE}, or run the command in your own terminal.",
            folder.display()
        ),
        Some(why) => format!(
            "commands never write in {} ({why}), so writing {shown} was refused. Run the \
             command in your own terminal.",
            folder.display()
        ),
    })
}

/// `stderr` of a failed sandboxed command, with the reason for each refused
/// write it reports and what the person can do.
pub(crate) fn note_refused_writes(stderr: String, exit_code: i32, sandboxed: bool) -> String {
    if !sandboxed || exit_code == 0 {
        return stderr;
    }
    let home = dirs::home_dir();
    let rows = crate::security_manifest::protected_rows();
    let scope = WriteScope::current(home.as_deref(), &rows, None);
    note_with(stderr, &scope, home.as_deref(), &rows)
}

#[cfg(test)]
pub(crate) fn note_with_for_tests(
    stderr: String,
    scope: &WriteScope,
    home: &Path,
    rows: &ProtectedRows,
) -> String {
    note_with(stderr, scope, Some(home), rows)
}

fn note_with(
    stderr: String,
    scope: &WriteScope,
    home: Option<&Path>,
    rows: &ProtectedRows,
) -> String {
    let (paths, programs, mount) = refusals(&stderr);
    let mut notes: Vec<String> = paths
        .iter()
        .filter_map(|p| explain(p, scope, home, rows))
        .collect();
    notes.extend(programs.iter().map(|n| n.to_string()));
    let low = stderr.to_ascii_lowercase();
    if low.contains("could not write domain") || low.contains("failed to write domain") {
        notes.push(
            "the sandbox refuses changing app and system settings (defaults, preferences). \
             Change them in your own terminal."
                .into(),
        );
    }
    if mount {
        notes.push(MOUNT_NOTE.into());
    }
    if let Workspace::None(Some(why)) = &scope.workspace {
        if !notes.is_empty() {
            notes.push(format!(
                "the workspace is not writable for commands: {why}."
            ));
        }
    }
    if notes.is_empty() {
        return stderr;
    }
    let body = notes
        .iter()
        .map(|n| format!("[Froglips: {n}]"))
        .collect::<Vec<_>>()
        .join("\n");
    if stderr.is_empty() {
        body
    } else {
        format!("{stderr}\n{body}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope_for(home: &Path, rows: &ProtectedRows, workspace: Workspace) -> WriteScope {
        WriteScope {
            workspace,
            temps: Vec::new(),
            caches: crate::security_manifest::tool_cache_places(home, rows),
            grants: Vec::new(),
        }
    }

    #[test]
    fn a_refused_write_names_the_path_and_how_to_allow_it() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap().join("h");
        std::fs::create_dir_all(home.join("proj")).unwrap();
        std::fs::create_dir_all(home.join("other/sub")).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::Folder(home.join("proj")));
        let other = home.join("other/sub/out.txt");
        let err = format!("sh: {}: Operation not permitted", other.display());
        let noted = note_with(err.clone(), &scope, Some(&home), &rows);
        assert!(noted.starts_with(&err), "{noted}");
        assert!(noted.contains(GRANT_PLACE), "{noted}");
        assert!(noted.contains(&home.join("other/sub").display().to_string()));
        // A protected file: the person's own terminal.
        let rc = home.join(".zshrc");
        let noted = note_with(
            format!("sh: {}: Operation not permitted", rc.display()),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(noted.contains("is protected"), "{noted}");
        assert!(!noted.contains(GRANT_PLACE), "{noted}");
        // The home folder's settings area can't be added.
        let cfg = home.join(".config/tool/x.json");
        std::fs::create_dir_all(home.join(".config")).unwrap();
        let noted = note_with(
            format!("open {}: Operation not permitted", cfg.display()),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(noted.contains("never write in"), "{noted}");
        // A refusal inside a writable place is about something else.
        let inside = home.join("proj/x");
        let plain = format!("cat: {}: Operation not permitted", inside.display());
        assert_eq!(note_with(plain.clone(), &scope, Some(&home), &rows), plain);
        assert_eq!(
            note_with("all good".into(), &scope, Some(&home), &rows),
            "all good"
        );
    }

    #[test]
    fn preference_and_disk_refusals_are_explained() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::None(None));
        let n = note_with(
            "Could not write domain com.example.x; exiting".into(),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(n.contains("app and system settings"), "{n}");
        // As the refusals read in the sandbox: a refused program, the disk
        // service missing, and the mount calls refused.
        for refused in [
            "/bin/sh: /usr/bin/hdiutil: Operation not permitted",
            "sh: line 1: /usr/sbin/diskutil: Operation not permitted",
            "Unable to run because unable to use the DiskManagement framework.\n\
             Common reasons include, but are not limited to, the DiskArbitration",
            "hdiutil: unmount failed: Operation not permitted",
            "hdiutil: attach failed - Permission denied",
            "umount: unmount(/Volumes/flcage): Operation not permitted",
            "mount_hfs: Operation not permitted",
            // The file-system extension service out of reach.
            "mount: Unable to invoke task",
            "mount: Final mount step ended with error: Couldn\u{2019}t communicate with a \
             helper application.",
        ] {
            let n = note_with(refused.into(), &scope, Some(&home), &rows);
            assert!(n.contains("mounting, unmounting"), "{refused}: {n}");
            assert!(!n.contains("writing"), "{refused}: {n}");
        }
        let n = note_with(
            "sh: line 1: /usr/bin/osascript: Operation not permitted".into(),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(n.contains("AppleScript tool"), "{n}");
        assert!(!n.contains("writing"), "{n}");
        // A path that only mentions mounting is still a refused write.
        std::fs::create_dir_all(home.join("mount_points")).unwrap();
        let w = home.join("mount_points/x");
        let n = note_with(
            format!("sh: {}: Operation not permitted", w.display()),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(n.contains("writing") && !n.contains("mounting"), "{n}");
    }

    /// Every program the notes call refused is refused by the profile.
    #[test]
    fn refused_programs_are_the_profiles() {
        use super::super::shell::{ESCAPE_RULES, SESSION_RULES};
        for (names, _) in REFUSED_PROGRAMS {
            for n in *names {
                let lit = format!("(literal \"{n}\")");
                assert!(
                    ESCAPE_RULES.contains(&lit) || SESSION_RULES.contains(&lit),
                    "{n}"
                );
            }
        }
    }

    /// A folder the person picked is stored where it really is and put in
    /// force; one the sandbox never writes in is refused; removing it takes
    /// it out again.
    #[test]
    fn added_folders_are_checked_stored_and_removed() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "added_folders_are_checked_stored_and_removed",
        ) else {
            return;
        };
        // SAFETY: this test runs alone in its own process.
        std::env::set_var("FROGLIPS_SETTINGS_DIR", home.join("cfg"));
        std::fs::create_dir_all(home.join("work/site")).unwrap();
        std::fs::create_dir_all(home.join(".config")).unwrap();
        std::os::unix::fs::symlink(home.join("work/site"), home.join("site-link")).unwrap();
        let listed = add_write_folder(&home.join("site-link")).unwrap();
        let real = home.join("work/site").to_string_lossy().into_owned();
        assert_eq!(
            listed,
            vec![WriteFolder {
                path: real.clone(),
                refused: None
            }]
        );
        assert_eq!(
            crate::settings::load().agent_write_folders,
            Some(vec![real.clone()])
        );
        let rows = crate::security_manifest::protected_rows();
        let scope = WriteScope::current(Some(&home), &rows, None);
        assert_eq!(scope.grants, vec![PathBuf::from(&real)]);
        for refused in [
            home.clone(),
            home.join(".config"),
            PathBuf::from("/usr/local"),
        ] {
            assert!(add_write_folder(&refused).is_err(), "{refused:?}");
        }
        assert_eq!(write_folders().len(), 1);
        assert!(remove_write_folder(&real).unwrap().is_empty());
        assert_eq!(crate::settings::load().agent_write_folders, None);
        assert!(granted().is_empty());
    }

    #[test]
    fn the_rules_refuse_first_and_list_every_place() {
        let scope = WriteScope {
            workspace: Workspace::Folder(PathBuf::from("/w/proj")),
            temps: vec![PathBuf::from("/t")],
            caches: vec![
                (PathBuf::from("/h/.npm"), false),
                (PathBuf::from("/h/.cargo/.global-cache"), true),
            ],
            grants: vec![PathBuf::from("/g")],
        };
        let r = scope.rules();
        assert!(r.starts_with("(deny file-write*)\n"), "{r}");
        for want in [
            "(subpath \"/w/proj\")",
            "(subpath \"/t\")",
            "(subpath \"/h/.npm\")",
            "(literal \"/h/.cargo/.global-cache\")",
            "(subpath \"/g\")",
            "(literal \"/dev/null\")",
            "(subpath \"/dev/fd\")",
        ] {
            assert!(r.contains(want), "{want}: {r}");
        }
        assert!(!r.contains("ttys"), "{r}");
    }
}
