//! Where sandboxed children may write. For a command no person approved,
//! every write is refused except in the project folder chosen as the
//! workspace, the command's own and the system's temporary folders, the
//! devices programs write to, the manifest's tool caches and the folders the
//! person added under Agent settings. The caches in the shared temporary and
//! cache folders that programs outside the sandbox load code from are refused
//! wherever writes go otherwise ([`LOADED_FROM_TEMP`]), and so are the
//! protected rows, whose rules follow in the profile.
//! person added under Agent settings. With no project folder chosen (none, or
//! home or a folder above it) the workspace adds nothing. A command a person
//! approved, and Full access, reach further (see [`Reach`]).
//! The protected-path rules that follow in the profile still refuse their
//! rows inside any of these.

use std::path::{Path, PathBuf};

use crate::security_manifest::{cage_write_refusal, path_under, ProtectedRows};

use super::cage_caches::{user_cache_dir, user_temp_dir};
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

/// How far a command's writes reach, by who let it run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Reach {
    /// No person saw it: approved automatically, scheduled, unattended or
    /// started from a chat channel.
    #[default]
    Unasked,
    /// A person approved this exact command or snippet in the dialog.
    Asked,
    /// Full access is on for this workspace, and a person is at the run.
    Full,
}

impl Reach {
    /// `asked` and `full` as the request states them; Full access counts only
    /// while the saved settings have it on for the current workspace.
    pub fn of(asked: bool, full: bool) -> Self {
        if full && full_access_saved() {
            Reach::Full
        } else if asked {
            Reach::Asked
        } else {
            Reach::Unasked
        }
    }
}

/// Whether the saved settings have Full access on where the agent works now.
fn full_access_saved() -> bool {
    let root = super::get_workspace_root();
    crate::settings::load_plain()
        .agent_full_access
        .is_some_and(|f| full_access_covers(&f, root.as_deref()))
}

fn full_access_covers(f: &crate::settings::AgentFullAccess, root: Option<&str>) -> bool {
    let plain = |p: &str| p.trim_end_matches('/').to_string();
    f.everywhere || root.is_some_and(|r| f.projects.iter().any(|p| plain(p) == plain(r)))
}

/// What the workspace adds to the places a child may write.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Workspace {
    /// Nothing, with the reason when a workspace was chosen.
    None(Option<String>),
    /// The chosen folder.
    Folder(PathBuf),
    /// No project folder chosen (none, or home or a folder above it):
    /// nothing. Home holds the startup files and program folders that run
    /// outside the sandbox later, and a command does not say what it writes.
    HomeWide,
    /// Everywhere but home's settings area, for a command a person approved.
    Everywhere {
        homes: Vec<PathBuf>,
        settings: Vec<PathBuf>,
    },
    /// Everywhere, for Full access. The protected rows still hold.
    Anywhere,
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
/// `/var/tmp` and this user's temporary and cache folders.
pub(crate) fn system_temps() -> Vec<PathBuf> {
    let mut out = vec![
        PathBuf::from("/private/tmp"),
        PathBuf::from("/private/var/tmp"),
    ];
    for p in [user_temp_dir(), user_cache_dir()].into_iter().flatten() {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Entries of the shared temporary folders (`/tmp`, `/var/tmp`, this user's)
/// that programs outside the sandbox load code from without checking it, `*`
/// for any characters. Commands never write them, whoever approved the
/// command; the same tools inside the sandbox use the command's own temporary
/// folder.
const LOADED_FROM_TEMP: &[&str] = &[
    // The program each developer tool in /usr/bin (git, make, clang) starts.
    "xcrun_db*",
    // Compiled code Node loads in place of a script's source.
    "node-compile-cache",
    "v8-compile-cache*",
    // Scripts as test runners, bundlers and loaders rewrote them.
    "jiti",
    "node-jiti",
    "tsx-*",
    "ts-node*",
    "ts-jest",
    "jest_*",
    "metro-*",
    "haste-map-*",
    "playwright-transform-cache*",
    // Packages bunx installed and runs again.
    "bunx-*",
];

/// The same for this user's cache folder: the modules Clang and Swift
/// compiled, and the plug-ins and build steps Xcode's tools recorded.
const LOADED_FROM_CACHE: &[&str] = &["clang", "org.llvm.clang*", "com.apple.DeveloperTools*"];

/// [`LOADED_FROM_TEMP`] and [`LOADED_FROM_CACHE`] with everything inside
/// them, as regexes of real paths, in any letter case.
fn loaded_elsewhere() -> [String; 2] {
    let names = |globs: &[&str]| -> String {
        globs
            .iter()
            .map(|g| {
                g.split('*')
                    .map(sbpl_regex_any_case)
                    .collect::<Vec<_>>()
                    .join("[^/]*")
            })
            .collect::<Vec<_>>()
            .join("|")
    };
    [
        format!(
            "^/private/((var/)?tmp|var/folders/[^/]+/[^/]+/T)/({})(/|$)",
            names(LOADED_FROM_TEMP)
        ),
        format!(
            "^/private/var/folders/[^/]+/[^/]+/C/({})(/|$)",
            names(LOADED_FROM_CACHE)
        ),
    ]
}

/// The rules that refuse writing [`loaded_elsewhere`]. They come after every
/// allowed place.
pub(crate) fn loaded_elsewhere_rules() -> String {
    let items: Vec<String> = loaded_elsewhere()
        .iter()
        .map(|re| format!("(regex #\"{re}\")"))
        .collect();
    format!("(deny file-write*\n  {})\n", items.join("\n  "))
}

/// Whether `p` is, or is inside, an entry of [`loaded_elsewhere`].
fn is_loaded_elsewhere(p: &Path) -> bool {
    static ENTRIES: once_cell::sync::Lazy<Vec<regex::Regex>> = once_cell::sync::Lazy::new(|| {
        loaded_elsewhere()
            .iter()
            .filter_map(|re| regex::Regex::new(re).ok())
            .collect()
    });
    let real = real_path(p);
    let real = real.to_string_lossy();
    ENTRIES.iter().any(|re| re.is_match(&real))
}

/// `p` where it really is, as far as it exists (a refused path often names
/// `/var/...`, which is `/private/var/...`).
fn real_path(p: &Path) -> PathBuf {
    p.ancestors()
        .find_map(|a| {
            let rest = p.strip_prefix(a).ok()?;
            Some(std::fs::canonicalize(a).ok()?.join(rest))
        })
        .unwrap_or_else(|| p.to_path_buf())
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
    /// `rows`, whose own temporary folder is `own` and whose writes go as far
    /// as `reach`.
    pub(crate) fn current(
        home: Option<&Path>,
        rows: &ProtectedRows,
        own: Option<&Path>,
        reach: Reach,
    ) -> Self {
        let homes: Vec<PathBuf> = home.map(home_spellings).unwrap_or_default();
        let mut temps: Vec<PathBuf> = own.map(Path::to_path_buf).into_iter().collect();
        temps.extend(system_temps());
        // A workspace inside a temporary folder is writable through it, so it
        // is not reported as one commands cannot write in.
        let in_temps = |root: &Path| {
            let real = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            temps.iter().any(|t| path_under(&real, t))
        };
        let chosen = super::workspace::chosen_root();
        let mut grants: Vec<PathBuf> = granted()
            .into_iter()
            .filter(|g| cage_write_refusal(g, home, rows, false).is_none())
            .collect();
        // A project kept in a hidden folder is still the project.
        if let (Reach::Asked, Ok(Some(root))) = (reach, &chosen) {
            if cage_write_refusal(root, home, rows, true).is_none() {
                grants.push(root.clone());
            }
        }
        let workspace = match chosen {
            _ if reach == Reach::Full => Workspace::Anywhere,
            _ if reach == Reach::Asked && !homes.is_empty() => Workspace::Everywhere {
                homes: homes.clone(),
                settings: rows.settings_areas.clone(),
            },
            Err(unavailable) => Workspace::None(Some(unavailable)),
            Ok(None) if homes.is_empty() => Workspace::None(None),
            Ok(None) => Workspace::HomeWide,
            Ok(Some(root)) if super::fs::holds_a_home(&root, &homes) => Workspace::HomeWide,
            Ok(Some(root)) => match cage_write_refusal(&root, home, rows, true) {
                Some(_) if in_temps(&root) => Workspace::Folder(root),
                Some(why) => Workspace::None(Some(why)),
                None => Workspace::Folder(root),
            },
        };
        let caches = homes
            .iter()
            .flat_map(|h| crate::security_manifest::tool_cache_places(h, rows))
            .collect();
        WriteScope {
            workspace,
            temps,
            caches,
            grants,
        }
    }

    /// The Seatbelt rules: refuse every write (for a command a person
    /// approved, only those in home's settings area; none with
    /// [`Workspace::Anywhere`]), then allow these places, then refuse what
    /// programs outside the sandbox load from the shared temporary folders.
    /// Rules that come later in the profile (protected rows, named pipes and
    /// sockets) still refuse what they name inside them.
    pub(crate) fn rules(&self) -> String {
        let mut r = String::new();
        match &self.workspace {
            Workspace::Anywhere => return loaded_elsewhere_rules(),
            Workspace::Everywhere { homes, settings } => {
                r.push_str(&home_wide_rules(homes, settings));
            }
            Workspace::None(_) | Workspace::HomeWide | Workspace::Folder(_) => {
                r.push_str("(deny file-write*)\n");
            }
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
        r.push_str(&loaded_elsewhere_rules());
        r
    }

    /// Whether a write to `p` falls in one of the places, before the
    /// protected rows (for the note on a refused write).
    fn allows(&self, p: &Path) -> bool {
        if is_loaded_elsewhere(p) {
            return false;
        }
        let workspace = match &self.workspace {
            Workspace::None(_) | Workspace::HomeWide => false,
            Workspace::Folder(w) => path_under(p, w),
            Workspace::Everywhere { homes, settings } => homes
                .iter()
                .all(|h| !super::fs::in_settings_area_with(p, h, settings)),
            Workspace::Anywhere => true,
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

/// Allow writing in `homes`, then refuse their settings area again (hidden
/// entries, `~/Library` apart from iCloud Drive and cloud storage), `settings`
/// included.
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
/// Where the person chooses the workspace.
pub(crate) const WORKSPACE_PLACE: &str = "Agent settings > Agent workspace";

/// What a refused write is told while no project folder is the workspace.
const NO_PROJECT_NOTE: &str = "no project folder is chosen as the workspace, so commands no \
     person approved write nothing in the home folder: only in temporary folders, package caches \
     and the folders you added. If a write was refused, choose the project folder as the \
     workspace under Agent settings > Agent workspace, or add a folder under Agent settings > \
     Folders commands may write to.";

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
    (
        &["/usr/bin/pbcopy", "/usr/bin/pbpaste"],
        "the sandbox refuses using the clipboard from commands. Use the clipboard_get and \
         clipboard_set tools, which ask you first, or run it in your own terminal.",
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

const SIGNAL_NOTE: &str = "the sandbox lets a command signal only the processes it \
     started itself, so other programs, Froglips and what earlier commands and background \
     tasks started are out of reach. Stop a background task with task_cancel, and other \
     programs in your own terminal.";

/// What the lines of a command's output report as refused.
#[derive(Default)]
struct Refusals {
    /// Absolute paths of refused writes, at most a few, in order.
    paths: Vec<PathBuf>,
    /// The notes for refused programs.
    programs: Vec<&'static str>,
    /// A mount or disk service was refused.
    mount: bool,
    /// A signal to a process outside the command's sandbox was refused.
    signal: bool,
    /// A connection to a local socket was refused.
    socket: bool,
    /// Something was refused that names no full path (a relative one).
    unnamed: bool,
}

/// Whether lowercased `low`, one line of output that reports a refusal, is
/// about sending a signal, as `kill` in sh, bash and zsh, `/bin/kill` and
/// Node print it.
fn reports_refused_signal(low: &str) -> bool {
    static KILL: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        crate::fixed::fixed_regex!(r"(^|[\s:(])kill(:|\s|$)|process\.kill|os\.kill|killpg")
    });
    (low.contains("operation not permitted") || low.contains("eperm")) && KILL.is_match(low)
}

/// Whether `p`, found at the very start of a line and followed by `:`, is
/// the name of the program printing the line (`/bin/sh: ...`) rather than a
/// path it reports.
fn is_program_prefix(line: &str, p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    line.strip_prefix(&*p.to_string_lossy())
        .is_some_and(|rest| rest.starts_with(':'))
        && std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// What the lines of `stderr` report as refused.
fn refusals(stderr: &str) -> Refusals {
    static PATH: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        crate::fixed::fixed_regex!(r#"(?:^|[\s'"`‘“(=:])(/[^\s'"`’”(),:;]+)"#)
    });
    let mut r = Refusals::default();
    for line in stderr.lines() {
        let low = line.to_ascii_lowercase();
        let start = low.trim_start();
        if MOUNT_PROGRAMS.iter().any(|w| start.starts_with(w))
            && MOUNT_SERVICE_REFUSALS.iter().any(|w| low.contains(w))
        {
            r.mount = true;
            continue;
        }
        if !reports_refusal(&low) {
            continue;
        }
        let mut found: Vec<PathBuf> = PATH
            .captures_iter(line)
            .map(|c| PathBuf::from(c[1].trim_end_matches(['.', ']', '}', '>'])))
            .collect();
        if found.first().is_some_and(|p| is_program_prefix(line, p)) {
            found.remove(0);
        }
        // A program the profile refuses to start, not a write.
        let refused = REFUSED_PROGRAMS.iter().find(|(names, _)| {
            found
                .iter()
                .any(|p| names.iter().any(|n| p == Path::new(n)))
        });
        if let Some((_, note)) = refused {
            if *note == MOUNT_NOTE {
                r.mount = true;
            } else if !r.programs.contains(note) {
                r.programs.push(note);
            }
            continue;
        }
        if MOUNT_REFUSALS.iter().any(|w| low.contains(w))
            || MOUNT_PROGRAMS.iter().any(|w| start.starts_with(w))
        {
            r.mount = true;
            continue;
        }
        if reports_refused_signal(&low) {
            r.signal = true;
            continue;
        }
        if !low.contains("operation not permitted") && !low.contains("eperm") {
            continue;
        }
        // A refused connection names the socket, which is no write.
        if found.iter().any(|p| is_socket(p)) {
            r.socket = true;
            continue;
        }
        r.unnamed |= found.is_empty();
        for p in found {
            if !r.paths.contains(&p) && r.paths.len() < 3 {
                r.paths.push(p);
            }
        }
    }
    r
}

/// Whether `p` is a local socket.
fn is_socket(p: &Path) -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::metadata(p).is_ok_and(|m| m.file_type().is_socket())
}

const SOCKET_NOTE: &str = "the sandbox refuses connecting to local sockets outside the \
     command's own temporary folder (name lookups and the system log excepted), so local \
     servers such as Docker, tmux or an editor can't be driven from commands. Run the \
     command in your own terminal.";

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
    if rows.cage_blocks_read(p) {
        return Some(format!(
            "{shown} holds private data (keys, tokens, passwords, history, mail, messages, \
             browser or app data), so commands can neither read nor change it. Use it in your \
             own terminal."
        ));
    }
    if let Some(var) = home.and_then(|h| super::cage_caches::tool_var_for(p, h)) {
        return Some(format!(
            "{shown} is in a cache that programs outside the sandbox run code from, so commands \
             never change it. They get one of their own, named by {var}: keep that variable as \
             it is set, or run the command in your own terminal."
        ));
    }
    if is_loaded_elsewhere(p) {
        return Some(format!(
            "{shown} is a cache that programs outside the sandbox load code from, so commands \
             never change it. Each command has a temporary folder of its own in TMPDIR: keep that \
             variable as it is set, or run the command in your own terminal."
        ));
    }
    if rows.cage_blocks_write(p) {
        return Some(format!(
            "{shown} is protected: programs outside the sandbox later run or load it, so \
             commands never change it. Make this change in your own terminal."
        ));
    }
    if scope.allows(p) {
        return missing_cache(p, scope);
    }
    let folder = existing_folder(p)?;
    let refused = |f: &Path| cage_write_refusal(f, home, rows, false);
    // Choosing a project folder helps only for a path in home.
    let no_project = scope.workspace == Workspace::HomeWide
        && home.is_some_and(|h| home_spellings(h).iter().any(|h| path_under(p, h)));
    let only = if matches!(scope.workspace, Workspace::Everywhere { .. }) {
        "commands do not change app and tool settings in the home folder, apart from the folders \
         you added"
    } else if no_project {
        "no project folder is chosen as the workspace, so commands no person approved write only \
         in temporary folders, package caches and the folders you added"
    } else {
        "commands no person approved write only in the workspace, temporary folders, package \
         caches and the folders you added"
    };
    // With no project folder, choosing one is the first way out.
    let choose = if no_project {
        format!("choose the project folder as the workspace under {WORKSPACE_PLACE}, ")
    } else {
        String::new()
    };
    let Some(why) = refused(&folder) else {
        return Some(format!(
            "{only}, so writing {shown} was refused. To allow it, {choose}add {}{} under \
             {GRANT_PLACE}, turn on Full access for this project, or run the command in your own \
             terminal.",
            folder.display(),
            hidden_hint(&folder, home),
        ));
    };
    // A tool's cache folder missing in a shared cache folder, which can't be
    // added itself: the tool's own folder can be made and added instead.
    let shared_cache = home.is_some_and(|h| {
        [".cache", "Library/Caches"]
            .iter()
            .any(|c| folder == h.join(c))
    });
    let missing = p
        .ancestors()
        .take_while(|a| *a != folder)
        .last()
        .filter(|m| shared_cache && *m != p && refused(m).is_none());
    Some(match missing {
        Some(m) => format!(
            "{only}, so writing {shown} was refused. To allow it, create the folder {} in your \
             own terminal and add it{} under {GRANT_PLACE}, or run the command in your own \
             terminal.",
            m.display(),
            hidden_hint(m, home),
        ),
        None if no_project => format!(
            "{only}, and never in {} ({why}), so writing {shown} was refused. To work on a \
             project, choose its folder as the workspace under {WORKSPACE_PLACE}, or run the \
             command in your own terminal.",
            folder.display()
        ),
        None => format!(
            "commands never write in {} ({why}), so writing {shown} was refused. Run the \
             command in your own terminal.",
            folder.display()
        ),
    })
}

/// For a refused write to `p` inside one of the tool caches: the cache is
/// not there yet and the folder it would be made in is missing too, which
/// the sandbox can't create in home. Else None (the refusal was for
/// something else).
fn missing_cache(p: &Path, scope: &WriteScope) -> Option<String> {
    let (cache, file) = scope.caches.iter().find(|(c, file)| match file {
        true => p == c,
        false => path_under(p, c),
    })?;
    // The cage creates the cache itself when the folder above it exists.
    if std::fs::metadata(cache.parent()?).is_ok() {
        return None;
    }
    let folder = if *file {
        cache.parent()?
    } else {
        cache.as_path()
    };
    Some(format!(
        "{} is a package cache commands may write in, but it does not exist yet and the \
         sandbox can't create the folders it would be in. Create it in your own terminal \
         (mkdir -p '{}') and run the command again.",
        cache.display(),
        folder.display()
    ))
}

/// How to reach `folder` in the folder picker when it is hidden (below
/// `home`, when it is there).
fn hidden_hint(folder: &Path, home: Option<&Path>) -> &'static str {
    let shown = home
        .and_then(|h| folder.strip_prefix(h).ok())
        .unwrap_or(folder);
    let hidden = shown
        .components()
        .any(|c| c.as_os_str().to_string_lossy().starts_with('.'));
    if hidden {
        " (in the folder picker, Command-Shift-. shows hidden folders)"
    } else {
        ""
    }
}

/// `stderr` of a failed sandboxed command, with the reason for each refused
/// write it reports and what the person can do.
pub(crate) fn note_refused_writes(
    stderr: String,
    exit_code: i32,
    sandboxed: bool,
    reach: Reach,
) -> String {
    if !sandboxed || exit_code == 0 {
        return stderr;
    }
    let home = dirs::home_dir();
    let rows = crate::security_manifest::protected_rows();
    let scope = WriteScope::current(home.as_deref(), &rows, None, reach);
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
    let found = refusals(&stderr);
    let mut notes: Vec<String> = found
        .paths
        .iter()
        .filter_map(|p| explain(p, scope, home, rows))
        .collect();
    notes.extend(found.programs.iter().map(|n| n.to_string()));
    let low = stderr.to_ascii_lowercase();
    if low.contains("could not write domain") || low.contains("failed to write domain") {
        notes.push(
            "the sandbox refuses changing app and system settings (defaults, preferences). \
             Change them in your own terminal."
                .into(),
        );
    }
    // LaunchServices refusing `open` (permErr), as `open` prints it.
    if low.contains("lsopenurls") && low.contains("error -54") {
        notes.push(
            "the sandbox refuses opening apps, files and web addresses from commands (open). \
             Use the open_app tool, which asks you first, or open it yourself."
                .into(),
        );
    }
    if found.mount {
        notes.push(MOUNT_NOTE.into());
    }
    if found.signal {
        notes.push(SIGNAL_NOTE.into());
    }
    if found.socket {
        notes.push(SOCKET_NOTE.into());
    }
    if let Workspace::None(Some(why)) = &scope.workspace {
        if !notes.is_empty() {
            notes.push(format!(
                "the workspace is not writable for commands: {why}."
            ));
        }
    }
    // A refused write named by a relative path is explained here.
    if scope.workspace == Workspace::HomeWide && found.unnamed {
        notes.push(NO_PROJECT_NOTE.into());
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

    #[test]
    fn an_approved_command_writes_everywhere_but_in_home_settings() {
        let _guard = crate::agent::workspace::WS_TEST_LOCK.lock();
        let home = PathBuf::from("/Users/someone");
        let rows = ProtectedRows::for_home(Some(&home));
        let asked = WriteScope::current(Some(&home), &rows, None, Reach::Asked);
        for ok in [
            "/Users/someone/Desktop/site/index.html",
            "/Users/someone/Library/CloudStorage/Box/a.txt",
            "/Volumes/Data/out.bin",
            "/opt/homebrew/share/x",
        ] {
            assert!(asked.allows(Path::new(ok)), "{ok}");
        }
        for no in [
            "/Users/someone/.config/tool/settings.toml",
            "/Users/someone/Library/Application Support/App/state",
        ] {
            assert!(!asked.allows(Path::new(no)), "{no}");
        }
        assert!(!asked.rules().contains("(deny file-write*)"));
        let full = WriteScope::current(Some(&home), &rows, None, Reach::Full);
        assert!(full.allows(Path::new("/Users/someone/.config/tool/settings.toml")));
        // Nothing is refused but the caches other programs load code from.
        assert_eq!(full.rules(), loaded_elsewhere_rules());
        for scope in [&asked, &full] {
            assert!(!scope.allows(Path::new("/private/tmp/jest_0/x")));
            assert!(scope.allows(Path::new("/private/tmp/jester/x")));
        }
        let unasked = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
        assert!(unasked.rules().starts_with("(deny file-write*)"));
        assert!(!unasked.allows(Path::new("/Volumes/Data/out.bin")));
    }

    #[test]
    fn full_access_counts_only_where_it_is_saved() {
        let on = |everywhere, projects: &[&str]| crate::settings::AgentFullAccess {
            everywhere,
            projects: projects.iter().map(|p| p.to_string()).collect(),
        };
        assert!(full_access_covers(&on(true, &[]), None));
        assert!(full_access_covers(&on(false, &["/w/a/"]), Some("/w/a")));
        assert!(!full_access_covers(&on(false, &["/w/a"]), Some("/w/ab")));
        assert!(!full_access_covers(&on(false, &["/w/a"]), None));
    }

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
        // A file the sandbox also keeps from being read is private data,
        // not a startup file.
        for secret in [".aws/credentials", ".ssh/id_test", ".ssh"] {
            let p = home.join(secret);
            let noted = note_with(
                format!("cat: {}: Operation not permitted", p.display()),
                &scope,
                Some(&home),
                &rows,
            );
            assert!(noted.contains("neither read nor change"), "{noted}");
            assert!(!noted.contains("run or load"), "{noted}");
        }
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
        for refused in [
            "/bin/sh: /usr/bin/pbpaste: Operation not permitted",
            "sh: line 1: /usr/bin/pbcopy: Operation not permitted",
        ] {
            let n = note_with(refused.into(), &scope, Some(&home), &rows);
            assert!(n.contains("the clipboard"), "{refused}: {n}");
            assert!(!n.contains("writing"), "{refused}: {n}");
        }
        for refused in [
            "_LSOpenURLsWithCompletionHandler() failed with error -54.",
            "LSOpenURLsWithRole() failed with error -54 for the URL https://example.invalid/.",
        ] {
            let n = note_with(refused.into(), &scope, Some(&home), &rows);
            assert!(n.contains("open_app tool"), "{refused}: {n}");
        }
        let other = "_LSOpenURLsWithCompletionHandler() failed with error -10814.";
        assert_eq!(note_with(other.into(), &scope, Some(&home), &rows), other);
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

    /// A refused connection to a local socket is explained as one, not as
    /// a refused write to the socket's path.
    #[test]
    fn a_refused_socket_connection_is_no_write() {
        let t = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(t.path()).unwrap();
        let home = dir.join("h");
        std::fs::create_dir_all(home.join("proj")).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::Folder(home.join("proj")));
        let sock = dir.join("s.sock");
        let _l = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let line = format!(
            "dial unix {}: connect: operation not permitted",
            sock.display()
        );
        let n = note_with(line.clone(), &scope, Some(&home), &rows);
        assert!(n.contains("local sockets"), "{n}");
        assert!(!n.contains("writing"), "{n}");
        // A plain file at a path is still a refused write.
        let file = dir.join("plain.txt");
        std::fs::write(&file, "x").unwrap();
        let n = note_with(
            format!("sh: {}: Operation not permitted", file.display()),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(!n.contains("local sockets"), "{n}");
    }

    /// A refused signal gets its own note, as each shell and `kill` print
    /// it, and the shell's name at the start of a line is no refused write.
    #[test]
    fn refused_signals_are_explained() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::None(None));
        for refused in [
            "/bin/sh: line 0: kill: (4242) - Operation not permitted",
            "/bin/bash: line 1: kill: (4242) - Operation not permitted",
            "kill: 4242: Operation not permitted",
            "zsh:kill:1: kill 4242 failed: operation not permitted",
            "Error: kill EPERM",
        ] {
            let n = note_with(refused.into(), &scope, Some(&home), &rows);
            assert!(n.contains("signal only the processes"), "{refused}: {n}");
            assert!(n.contains("task_cancel"), "{refused}: {n}");
            assert!(!n.contains("protected") && !n.contains("writing"), "{n}");
        }
        for other in [
            "/bin/sh: line 1: skill: command not found",
            "the job was killed: out of memory",
        ] {
            assert_eq!(note_with(other.into(), &scope, Some(&home), &rows), other);
        }
        // A refused write reported by a shell names the file, not the shell.
        std::fs::create_dir_all(home.join("other")).unwrap();
        let w = home.join("other/x");
        let n = note_with(
            format!("/bin/sh: {}: Operation not permitted", w.display()),
            &scope,
            Some(&home),
            &rows,
        );
        assert!(n.contains(&format!("writing {}", w.display())), "{n}");
        assert!(!n.contains("/bin/sh is protected"), "{n}");
    }

    /// A tool's cache folder that does not exist yet in a shared cache
    /// folder is named as the one to make and add; a hidden one says how
    /// the picker shows it; a settings folder is never offered.
    #[test]
    fn a_missing_cache_folder_is_named_to_add() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        for d in [".cache", "Library/Caches", ".config", "tools/.out"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::None(None));
        let note = |p: &Path| {
            note_with(
                format!("touch: {}: Operation not permitted", p.display()),
                &scope,
                Some(&home),
                &rows,
            )
        };
        for (p, add) in [
            (".cache/newtool/v1/blob", ".cache/newtool"),
            ("Library/Caches/NewTool/x/y", "Library/Caches/NewTool"),
        ] {
            let n = note(&home.join(p));
            let add = home.join(add);
            assert!(
                n.contains(&format!("create the folder {} in your", add.display())),
                "{n}"
            );
            assert!(n.contains(GRANT_PLACE), "{n}");
            assert_eq!(
                n.contains("Command-Shift-."),
                add.starts_with(home.join(".cache"))
            );
        }
        // An existing hidden folder is named with the picker hint.
        let n = note(&home.join("tools/.out/x"));
        assert!(
            n.contains(&format!(
                "add {} (in the folder picker",
                home.join("tools/.out").display()
            )),
            "{n}"
        );
        // A file right in a shared folder, and a settings folder, are not offered.
        let n = note(&home.join(".cache/stray"));
        assert!(
            n.contains("never write in") && !n.contains("create the folder"),
            "{n}"
        );
        let n = note(&home.join(".config/newtool/settings.json"));
        assert!(
            n.contains("never write in") && !n.contains("create the folder"),
            "{n}"
        );
    }

    /// A write refused inside a tool cache whose folders are missing says
    /// which folder to make; once the folder above the cache is there, the
    /// sandbox makes the cache itself and the note says nothing.
    #[test]
    fn a_cache_whose_folders_are_missing_is_explained() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::None(None));
        let note = |p: &Path| {
            note_with(
                format!("mkdir: {}: Operation not permitted", p.display()),
                &scope,
                Some(&home),
                &rows,
            )
        };
        let tarball = home.join(".hex/packages/hexpm/x.tar");
        let n = note(&tarball);
        assert!(
            n.contains(&format!(
                "mkdir -p '{}'",
                home.join(".hex/packages").display()
            )),
            "{n}"
        );
        let n = note(&home.join(".hex/cache.ets"));
        assert!(
            n.contains(&format!("mkdir -p '{}'", home.join(".hex").display())),
            "{n}"
        );
        std::fs::create_dir_all(home.join(".hex")).unwrap();
        let plain = format!("mkdir: {}: Operation not permitted", tarball.display());
        assert_eq!(note(&tarball), plain);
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
        let scope = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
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

    /// A workspace in a temporary folder is writable through it, so a refused
    /// write is not blamed on the workspace there; a system folder still is.
    #[test]
    fn a_workspace_in_a_temporary_folder_is_not_called_unwritable() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "a_workspace_in_a_temporary_folder_is_not_called_unwritable",
        ) else {
            return;
        };
        // SAFETY: this test runs alone in its own process.
        std::env::set_var("FROGLIPS_SETTINGS_DIR", home.join("cfg"));
        let _g = super::super::workspace::WS_TEST_LOCK.lock();
        let t = tempfile::tempdir().unwrap();
        let ws = std::fs::canonicalize(t.path()).unwrap();
        let rows = crate::security_manifest::protected_rows();
        let rc = home.join(".zshrc");
        let refused = format!("sh: {}: Operation not permitted", rc.display());
        super::super::workspace::set_root_for_tests(Some(ws.to_string_lossy().into())).unwrap();
        let scope = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
        assert_eq!(scope.workspace, Workspace::Folder(ws.clone()));
        let n = note_with(refused.clone(), &scope, Some(&home), &rows);
        assert!(n.contains("is protected"), "{n}");
        assert!(!n.contains("workspace is not writable"), "{n}");
        super::super::workspace::set_root_for_tests(Some("/Library".into())).unwrap();
        let scope = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
        assert_eq!(
            scope.workspace,
            Workspace::None(Some("it is a system folder".into()))
        );
        let n = note_with(refused, &scope, Some(&home), &rows);
        assert!(n.contains("workspace is not writable"), "{n}");
        super::super::workspace::set_root_for_tests(None).unwrap();
    }

    /// With no project folder chosen, a refused write in home says to choose
    /// one or, where the folder may be added, to add it; a refusal that
    /// names a relative path is explained too. A chosen project says none
    /// of this.
    #[test]
    fn without_a_project_folder_a_refused_write_says_to_choose_one() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap().join("h");
        std::fs::create_dir_all(home.join("work/app")).unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &|_| None);
        let scope = scope_for(&home, &rows, Workspace::HomeWide);
        let allowed = format!("(subpath {})", sbpl_quote(&home.to_string_lossy()));
        assert!(!scope.rules().contains(&allowed), "{}", scope.rules());
        assert!(!scope.allows(&home.join("work/app/out.txt")));
        assert!(!scope.allows(&home.join("notes.txt")));
        let note = |line: String| note_with(line, &scope, Some(&home), &rows);
        // In a project in home: both ways out are named.
        let p = home.join("work/app/out.txt");
        let n = note(format!("sh: {}: Operation not permitted", p.display()));
        assert!(n.contains("no project folder is chosen"), "{n}");
        assert!(
            n.contains(WORKSPACE_PLACE) && n.contains(GRANT_PLACE),
            "{n}"
        );
        assert!(
            n.contains(&format!("add {}", home.join("work/app").display())),
            "{n}"
        );
        // Right in home, which can't be added: only the workspace helps.
        let p = home.join("notes.txt");
        let n = note(format!("sh: {}: Operation not permitted", p.display()));
        assert!(n.contains("no project folder is chosen"), "{n}");
        assert!(
            n.contains(WORKSPACE_PLACE) && !n.contains(GRANT_PLACE),
            "{n}"
        );
        // A relative path, as a shell started in home reports it.
        for line in [
            "sh: notes.txt: Operation not permitted",
            "/bin/sh: line 1: out/x.txt: Operation not permitted",
        ] {
            let n = note(line.into());
            assert!(n.starts_with(line) && n.contains(NO_PROJECT_NOTE), "{n}");
        }
        assert!(NO_PROJECT_NOTE.contains(WORKSPACE_PLACE) && NO_PROJECT_NOTE.contains(GRANT_PLACE));
        // Outside home a project folder would not help, so none is offered.
        let n = note("sh: /usr/local/lib/x: Operation not permitted".into());
        assert!(!n.contains("no project folder"), "{n}");
        // A protected file is still told as one, and nothing refused adds nothing.
        let n = note(format!(
            "sh: {}: Operation not permitted",
            home.join(".zshrc").display()
        ));
        assert!(n.contains("is protected"), "{n}");
        assert_eq!(note("all good".into()), "all good");
        // With a project chosen the same refusals say nothing about choosing one.
        let chosen = scope_for(&home, &rows, Workspace::Folder(home.join("work/app")));
        let line = "sh: notes.txt: Operation not permitted";
        assert_eq!(note_with(line.into(), &chosen, Some(&home), &rows), line);
        let n = note_with(
            format!(
                "sh: {}: Operation not permitted",
                home.join("notes.txt").display()
            ),
            &chosen,
            Some(&home),
            &rows,
        );
        assert!(!n.contains("no project folder"), "{n}");
    }

    /// No folder, home itself and a folder above home are no project folder:
    /// the workspace then adds no place to write. A folder in home is one.
    #[test]
    fn home_or_a_folder_above_it_is_no_project_folder() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "home_or_a_folder_above_it_is_no_project_folder",
        ) else {
            return;
        };
        // SAFETY: this test runs alone in its own process.
        std::env::set_var("FROGLIPS_SETTINGS_DIR", home.join("cfg"));
        let _g = super::super::workspace::WS_TEST_LOCK.lock();
        std::fs::create_dir_all(home.join("work/app")).unwrap();
        let rows = crate::security_manifest::protected_rows();
        let above = home.parent().unwrap().to_path_buf();
        for root in [None, Some(home.clone()), Some(above)] {
            let named = root.as_ref().map(|r| r.to_string_lossy().into_owned());
            super::super::workspace::set_root_for_tests(named).unwrap();
            let scope = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
            assert_eq!(scope.workspace, Workspace::HomeWide, "{root:?}");
            let allowed = format!("(subpath {})", sbpl_quote(&home.to_string_lossy()));
            assert!(!scope.rules().contains(&allowed), "{root:?}");
        }
        let proj = home.join("work/app");
        super::super::workspace::set_root_for_tests(Some(proj.to_string_lossy().into())).unwrap();
        let scope = WriteScope::current(Some(&home), &rows, None, Reach::Unasked);
        assert_eq!(scope.workspace, Workspace::Folder(proj.clone()));
        let allowed = format!("(subpath {})", sbpl_quote(&proj.to_string_lossy()));
        assert!(scope.rules().contains(&allowed));
        super::super::workspace::set_root_for_tests(None).unwrap();
    }

    #[test]
    fn the_rules_refuse_first_and_list_every_place() {
        let scope = WriteScope {
            workspace: Workspace::Folder(PathBuf::from("/w/proj")),
            temps: vec![PathBuf::from("/t")],
            caches: vec![
                (PathBuf::from("/h/.cache/pip"), false),
                (PathBuf::from("/h/.cargo/.global-cache"), true),
            ],
            grants: vec![PathBuf::from("/g")],
        };
        let r = scope.rules();
        assert!(r.starts_with("(deny file-write*)\n"), "{r}");
        for want in [
            "(subpath \"/w/proj\")",
            "(subpath \"/t\")",
            "(subpath \"/h/.cache/pip\")",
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
