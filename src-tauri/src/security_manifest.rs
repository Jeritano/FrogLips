//! Single source of truth for Froglips' path-safety + prompt-injection
//! security definitions, loaded ONCE from the checked-in
//! `security-manifest.json` (`include_str!`, so it is baked into the binary and
//! cannot drift from the build at runtime).
//!
//! Both the Rust path gates (`agent::fs`, `commands::path_safety`),
//! the Seatbelt cage (`agent::shell`), and the injection scanner
//! (`agent::injection_scan`) consume THIS module instead of carrying their own
//! literal denylist arrays — eliminating the hand-synced duplication that was
//! the largest "keep these N copies in lockstep" hazard in the codebase.
//!
//! The TS renderer side imports the same JSON directly (it has no FFI into this
//! module); cross-language parity is pinned by tests, not shared code.
//!
//! A wrong entry in the manifest is a vulnerability — every consumer is guarded
//! by a behavior-snapshot test (`agent::fs` battery, `agent::shell` deny-set,
//! the additive injection-token tests).

use serde::Deserialize;
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

mod shell_text;
use shell_text::{Runs, WILD};

/// Format characters HFS+ leaves out of name comparisons.
fn is_ignorable(c: char) -> bool {
    matches!(c as u32, 0x200C..=0x200F | 0x202A..=0x202E | 0x206A..=0x206F | 0xFEFF)
}

/// A file name folded so that every spelling macOS treats as the same name
/// folds to the same string: canonical decomposition, full case folding
/// (`ſ`→`s`, `K`→`k`, `ﬁ`→`fi`, `ẞ`→`ss`) and the HFS+-ignored characters
/// removed. It errs toward calling names equal, so use it for deny checks only,
/// never to decide that a path is allowed.
pub fn fold_name(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    let folded: String = s
        .nfd()
        .filter(|c| !is_ignorable(*c))
        // Capital sharp s lowercases to `ß`, whose fold is `ss`.
        .map(|c| if c == '\u{1E9E}' { '\u{DF}' } else { c })
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect();
    folded.nfd().collect()
}

fn names_equal_folded(a: &OsStr, b: &OsStr) -> bool {
    if a == b {
        return true;
    }
    match (a.to_str(), b.to_str()) {
        (Some(a), Some(b)) if a.is_ascii() && b.is_ascii() => a.eq_ignore_ascii_case(b),
        (Some(a), Some(b)) => fold_name(a) == fold_name(b),
        _ => false,
    }
}

/// True when `p` is `prefix` or inside it, comparing each component with
/// [`fold_name`]. For deny checks.
pub fn path_under(p: &Path, prefix: &Path) -> bool {
    let mut pc = p.components();
    for pre in prefix.components() {
        match pc.next() {
            Some(c) if names_equal_folded(c.as_os_str(), pre.as_os_str()) => {}
            _ => return false,
        }
    }
    true
}

/// A hidden name typed with non-ASCII characters that fold to a plain ASCII
/// name (`.zſhenv`). Shells and tools read such a file as the ASCII name, so a
/// new file may not be created under it.
pub fn is_lookalike_hidden_name(name: &str) -> bool {
    if name.is_ascii() {
        return false;
    }
    let folded = fold_name(name);
    folded.is_ascii() && folded.starts_with('.')
}

/// Where absolute path `p` really is: every symlink on the way followed (also
/// dangling ones), as far as the links lead, with the rest of the path
/// appended. A write through `~/.zshrc -> ~/dotfiles/zshrc` lands at the
/// second path, so deny lists hold both. Also returns where each symlink
/// followed on the way sits (spelled with its folder already resolved):
/// replacing any one of them would send `p` somewhere else.
pub fn link_chain(p: &Path) -> (PathBuf, Vec<PathBuf>) {
    enum Step {
        Name(OsString),
        Up,
    }
    fn push(todo: &mut Vec<Step>, path: &Path) {
        for c in path.components().rev() {
            match c {
                Component::Normal(n) => todo.push(Step::Name(n.to_owned())),
                Component::ParentDir => todo.push(Step::Up),
                _ => {}
            }
        }
    }
    if !p.is_absolute() {
        return (p.to_path_buf(), Vec::new());
    }
    let mut todo = Vec::new();
    push(&mut todo, p);
    let mut out = PathBuf::from("/");
    let mut links = Vec::new();
    let mut hops = 0;
    while let Some(step) = todo.pop() {
        let name = match step {
            Step::Up => {
                out.pop();
                continue;
            }
            Step::Name(name) => name,
        };
        let next = out.join(&name);
        let is_link = std::fs::symlink_metadata(&next).is_ok_and(|m| m.file_type().is_symlink());
        match is_link.then(|| std::fs::read_link(&next).ok()).flatten() {
            Some(target) if hops < 40 => {
                hops += 1;
                if !links.contains(&next) {
                    links.push(next);
                }
                if target.is_absolute() {
                    out = PathBuf::from("/");
                }
                push(&mut todo, &target);
            }
            _ => out = next,
        }
    }
    (out, links)
}

/// The macOS data volume, where `/Users`, `/Library`, `/private` and the other
/// firmlinked folders also appear.
const DATA_VOLUME: &str = "/System/Volumes/Data";

/// `p` spelled without a leading `/System/Volumes/Data` when the shorter path
/// is the same place (a firmlink, such as `/Users`), so every gate compares
/// one spelling. Other paths come back unchanged.
pub fn without_data_volume_prefix(p: &Path) -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    let prefix = Path::new(DATA_VOLUME);
    if !path_under(p, prefix) {
        return p.to_path_buf();
    }
    let rest: PathBuf = p.components().skip(prefix.components().count()).collect();
    if rest.as_os_str().is_empty() {
        return p.to_path_buf();
    }
    let short = Path::new("/").join(&rest);
    // Compare the deepest folder both spellings have.
    let (mut long_dir, mut short_dir) = (p.to_path_buf(), short.clone());
    loop {
        if let (Ok(a), Ok(b)) = (std::fs::metadata(&long_dir), std::fs::metadata(&short_dir)) {
            let same = a.dev() == b.dev() && a.ino() == b.ino();
            let at_root = short_dir == Path::new("/");
            return if same && !at_root {
                short
            } else {
                p.to_path_buf()
            };
        }
        if !(long_dir.pop() && short_dir.pop()) {
            return p.to_path_buf();
        }
    }
}

/// A home-relative folder whose matching entries tools load as code on start
/// (`*.pth` in the Python user site). Components may hold `*`, matching any
/// run of characters within one name.
#[derive(Debug, Clone)]
pub struct StartupCodeFolder {
    /// Absolute folder pattern, one glob per component, as spelled.
    pub raw: Vec<String>,
    /// The same, folded, for matching.
    folder: Vec<String>,
    /// Name globs inside the folder, as spelled.
    pub raw_names: Vec<String>,
    names: Vec<String>,
    /// Names the globs do not cover, as spelled.
    pub raw_except: Vec<String>,
    except: Vec<String>,
}

/// Glob match of one folded name against a folded pattern with `*`.
fn glob_name(pat: &str, name: &str) -> bool {
    let parts: Vec<&str> = pat.split('*').collect();
    if parts.len() == 1 {
        return pat == name;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if name.len() < first.len() + last.len() || !name.starts_with(first) || !name.ends_with(last) {
        return false;
    }
    let mut rest = &name[first.len()..name.len() - last.len()];
    for mid in &parts[1..parts.len() - 1] {
        match rest.find(mid) {
            Some(i) => rest = &rest[i + mid.len()..],
            None => return false,
        }
    }
    true
}

fn raw_components(p: &Path) -> Vec<String> {
    p.components()
        .filter_map(|c| match c {
            Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect()
}

fn folded_components(p: &Path) -> Vec<String> {
    raw_components(p).iter().map(|c| fold_name(c)).collect()
}

impl StartupCodeFolder {
    /// Entries named `names` (with `*`), but not `except`, in `folder`.
    #[cfg(test)]
    pub(crate) fn in_folder(folder: &Path, names: &[String], except: &[String]) -> Self {
        Self::new(raw_components(folder), names, except)
    }

    fn new(raw: Vec<String>, names: &[String], except: &[String]) -> Self {
        StartupCodeFolder {
            folder: raw.iter().map(|c| fold_name(c)).collect(),
            raw,
            names: names.iter().map(|n| fold_name(n)).collect(),
            raw_names: names.to_vec(),
            except: except.iter().map(|n| fold_name(n)).collect(),
            raw_except: except.to_vec(),
        }
    }

    /// True when `p` is a matching entry in the folder, or inside one.
    pub fn covers(&self, p: &Path) -> bool {
        self.covers_folded(&folded_components(p))
    }

    /// [`Self::covers`] for a path given as its [`folded_components`].
    fn covers_folded(&self, comps: &[String]) -> bool {
        if comps.len() <= self.folder.len()
            || !self.folder.iter().zip(comps).all(|(g, c)| glob_name(g, c))
        {
            return false;
        }
        let name = &comps[self.folder.len()];
        self.names.iter().any(|g| glob_name(g, name))
            && !self.except.iter().any(|g| glob_name(g, name))
    }

    /// True when `p` is the folder or a folder above it: moving something
    /// there could carry a matching entry in.
    pub fn is_level(&self, p: &Path) -> bool {
        let comps = folded_components(p);
        !comps.is_empty()
            && comps.len() <= self.folder.len()
            && self.folder.iter().zip(&comps).all(|(g, c)| glob_name(g, c))
    }

    /// Existing folders on disk that match, for finding linked ones.
    fn existing(&self) -> Vec<PathBuf> {
        let mut found = vec![PathBuf::from("/")];
        for (g, raw) in self.folder.iter().zip(&self.raw) {
            let mut next = Vec::new();
            for dir in &found {
                if !g.contains('*') {
                    let p = dir.join(raw);
                    if std::fs::symlink_metadata(&p).is_ok() {
                        next.push(p);
                    }
                    continue;
                }
                let Ok(rd) = std::fs::read_dir(dir) else {
                    continue;
                };
                for e in rd.flatten().take(64) {
                    if glob_name(g, &fold_name(&e.file_name().to_string_lossy())) {
                        next.push(e.path());
                    }
                }
            }
            found = next;
            if found.is_empty() {
                break;
            }
        }
        found
    }
}

/// The protected rows as absolute paths for one home folder. Each list also
/// holds the real location of any row reached through a symlink.
#[derive(Debug, Default)]
pub struct ProtectedRows {
    /// Blocked from the agent read gate.
    pub read: Vec<PathBuf>,
    /// Blocked from every write gate (holds every `read` row too).
    pub write: Vec<PathBuf>,
    /// Denied inside the shell cage.
    pub sandbox_deny: Vec<PathBuf>,
    /// Symlinks on the way to any row. They may not be replaced, removed or
    /// moved, which would point the row somewhere else.
    pub links: Vec<PathBuf>,
    /// Folders whose matching entries run as code; written by no gate.
    pub startup_code: Vec<StartupCodeFolder>,
    /// Folded name endings no gate writes anywhere (`.zwc`).
    pub name_suffixes: Vec<String>,
    /// Folded name globs no gate writes anywhere (`.zshrc`, `.zcompdump*`).
    pub names_anywhere: Vec<String>,
    /// Folders in home outside its hidden entries and `~/Library` that the
    /// XDG variables move settings to, as named and where they really are:
    /// part of home's settings area, like `~/.config`.
    pub settings_areas: Vec<PathBuf>,
}

fn rows_and_real_locations(mut out: Vec<PathBuf>, links: &mut Vec<PathBuf>) -> Vec<PathBuf> {
    let mut listed = std::collections::HashSet::new();
    out.retain(|p| listed.insert(p.clone()));
    for i in 0..out.len() {
        let (real, passed) = link_chain(&out[i]);
        if listed.insert(real.clone()) {
            out.push(real);
        }
        for l in passed {
            if !links.contains(&l) {
                links.push(l);
            }
        }
    }
    out
}

/// Rows looked up by path without going through the whole list.
struct RowSet(std::collections::HashSet<String>);

impl RowSet {
    fn of<'p>(rows: impl IntoIterator<Item = &'p PathBuf>) -> Self {
        RowSet(
            rows.into_iter()
                .map(|r| folded_components(r).join("/"))
                .collect(),
        )
    }

    /// True when the path with [`folded_components`] `comps` lies inside a
    /// row, or is one (`itself`).
    fn holds(&self, comps: &[String], itself: bool) -> bool {
        let mut at = String::new();
        let last = comps.len().saturating_sub(usize::from(!itself));
        for (i, c) in comps[..last].iter().enumerate() {
            if i > 0 {
                at.push('/');
            }
            at.push_str(c);
            if self.0.contains(&at) {
                return true;
            }
        }
        false
    }
}

/// Drop the rows that lie inside another row of `rows` or that a pattern of
/// `globs` covers. What the list blocks stays the same.
fn prune_covered(rows: &mut Vec<PathBuf>, globs: &[StartupCodeFolder]) {
    let all = RowSet::of(rows.iter());
    let mut seen = std::collections::HashSet::new();
    rows.retain(|r| {
        let comps = folded_components(r);
        seen.insert(comps.join("/"))
            && !all.holds(&comps, false)
            && !globs.iter().any(|g| g.covers_folded(&comps))
    });
}

/// Startup files read for the variables that move a `runsLater` base
/// (`ZDOTDIR`, `RUSTUP_HOME`, ...), the folders they put on `PATH` and the
/// files they source. They are themselves protected rows, so what they say
/// cannot be changed from inside the cage.
const SYSTEM_STARTUP_FILES: &[&str] = &[
    "/etc/zshenv",
    "/etc/zprofile",
    "/etc/zshrc",
    "/etc/profile",
    "/etc/bashrc",
];
const HOME_STARTUP_FILES: &[&str] = &[
    ".bash_profile",
    ".bash_login",
    ".bashrc",
    ".profile",
    ".config/fish/config.fish",
];
/// Folders whose files a shell's startup files usually all source.
const HOME_STARTUP_FOLDERS: &[&str] = &[".bashrc.d", ".config/fish/conf.d"];
const ZSH_STARTUP_FILES: &[&str] = &[".zshenv", ".zprofile", ".zshrc", ".zlogin"];
const ZSH_STARTUP_FOLDERS: &[&str] = &[".zshrc.d", ".zsh.d"];
const STARTUP_FILE_MAX: usize = 256 * 1024;
/// At most this many startup, sourced and git config files are read.
const STARTUP_FILES_READ_MAX: usize = 128;
/// The files `path_helper` builds the login `PATH` from.
const SYSTEM_PATH_FILES: &str = "/etc/paths";
const SYSTEM_PATH_FOLDER: &str = "/etc/paths.d";
/// git's system and user config files, before the ones `XDG_CONFIG_HOME`
/// and `GIT_CONFIG_GLOBAL` move.
const GIT_SYSTEM_CONFIGS: &[&str] = &[
    "/etc/gitconfig",
    "/opt/homebrew/etc/gitconfig",
    "/usr/local/etc/gitconfig",
    "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
    "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig",
];
const GIT_HOME_CONFIGS: &[&str] = &[".gitconfig", ".config/git/config"];
/// The variables that move the XDG folders, with each one's default in home.
pub(crate) const XDG_VARS: &[(&str, &str)] = &[
    ("XDG_CONFIG_HOME", ".config"),
    ("XDG_CACHE_HOME", ".cache"),
    ("XDG_DATA_HOME", ".local/share"),
    ("XDG_STATE_HOME", ".local/state"),
];

/// `${NAME:=word}` and `${NAME=word}` expansions, which assign `word` when
/// `NAME` is unset (`: ${ZDOTDIR:=$HOME/.zsh}`), for the names in `wanted`
/// (every name when it is empty).
fn default_assignments<'a>(text: &'a str, wanted: &[&str]) -> Vec<(&'a str, &'a str)> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(off) = text[at..].find("${") {
        let start = at + off + 2;
        at = start;
        let mut j = start;
        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
            j += 1;
        }
        let name = &text[start..j];
        let value_at = if text[j..].starts_with(":=") {
            j + 2
        } else if text[j..].starts_with('=') {
            j + 1
        } else {
            continue;
        };
        let mut depth = 1;
        let mut end = value_at;
        while end < bytes.len() && bytes[end] != b'\n' {
            match bytes[end] {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => {}
            }
            if depth == 0 {
                break;
            }
            end += 1;
        }
        if depth == 0 && !name.is_empty() && (wanted.is_empty() || wanted.contains(&name)) {
            out.push((name, &text[value_at..end]));
        }
    }
    out
}

/// `text` with every backslash-newline pair removed, as the shell and git
/// join a line continued with `\` (a comment is never continued).
fn joined_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let slashes = body.chars().rev().take_while(|c| *c == '\\').count();
        let comment = body.trim_start().starts_with('#');
        if slashes % 2 == 1 && line.ends_with('\n') && !comment {
            out.push_str(&body[..body.len() - 1]);
        } else {
            out.push_str(line);
        }
    }
    out
}

/// A git config value with quotes, escapes and a trailing comment removed.
fn git_value(raw: &str) -> String {
    let mut out = String::new();
    let mut quoted = false;
    let mut chars = raw.trim().chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' => {
                if let Some(n) = chars.next() {
                    out.push(match n {
                        'n' => '\n',
                        't' => '\t',
                        n => n,
                    });
                }
            }
            '#' | ';' if !quoted => break,
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

/// What one git config file names: `(included files, hook and template
/// folders, command lines)`, raw. Keys are matched without case, the way git
/// reads them. A command line is a value git runs, with the shell or as a
/// program with arguments: every key known to hold one, and any value that
/// starts with `!`.
fn git_config_names(text: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    // Keys whose value is a command or a program (`*`: any key of the section).
    const COMMAND_KEYS: &[(&str, &str)] = &[
        ("core", "fsmonitor"),
        ("core", "sshcommand"),
        ("core", "editor"),
        ("core", "pager"),
        ("core", "askpass"),
        ("core", "gitproxy"),
        ("core", "alternaterefscommand"),
        ("sequence", "editor"),
        ("gpg", "program"),
        ("gpg", "defaultkeycommand"),
        ("credential", "helper"),
        ("diff", "command"),
        ("diff", "textconv"),
        ("diff", "external"),
        ("merge", "driver"),
        ("filter", "clean"),
        ("filter", "smudge"),
        ("filter", "process"),
        ("mergetool", "cmd"),
        ("mergetool", "path"),
        ("difftool", "cmd"),
        ("difftool", "path"),
        ("guitool", "cmd"),
        ("interactive", "difffilter"),
        ("browser", "cmd"),
        ("browser", "path"),
        ("man", "cmd"),
        ("man", "path"),
        ("web", "browser"),
        ("instaweb", "httpd"),
        ("instaweb", "browser"),
        ("uploadpack", "packobjectshook"),
        ("remote", "uploadpack"),
        ("remote", "receivepack"),
        ("sendemail", "sendmailcmd"),
        ("sendemail", "smtpserver"),
        ("sendemail", "tocmd"),
        ("sendemail", "cccmd"),
        ("sendemail", "headercmd"),
        ("imap", "tunnel"),
        ("trailer", "command"),
        ("trailer", "cmd"),
        ("hook", "command"),
        ("tar", "command"),
        ("alias", "*"),
        ("pager", "*"),
    ];
    let (mut includes, mut folders, mut commands) = (Vec::new(), Vec::new(), Vec::new());
    let mut section = String::new();
    for line in joined_lines(text).lines().take(20_000) {
        let mut l = line.trim();
        if let Some(rest) = l.strip_prefix('[') {
            let Some((head, after)) = rest.split_once(']') else {
                continue;
            };
            let head = head.trim();
            let name = head
                .split(|c: char| c.is_whitespace() || c == '.')
                .next()
                .unwrap_or("");
            section = name.to_ascii_lowercase();
            l = after.trim();
        }
        if l.starts_with(['#', ';']) {
            continue;
        }
        let Some((key, value)) = l.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = git_value(value);
        match (section.as_str(), key.as_str()) {
            ("include" | "includeif", "path") => includes.push(value),
            ("core", "hookspath") | ("init", "templatedir") => folders.push(value),
            (s, k) => {
                let listed = COMMAND_KEYS
                    .iter()
                    .any(|(ps, pk)| *ps == s && (*pk == k || *pk == "*"));
                // An alias without `!` is a git command, not a program.
                if value.starts_with('!') || (listed && s != "alias") {
                    commands.push(value);
                }
            }
        }
    }
    (includes, folders, commands)
}

/// `p` with `.` and `..` resolved by name.
fn lexical_path(p: &Path) -> PathBuf {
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

/// A startup or config file's text, following a link to it the way the
/// shells and git do. None when it is missing, unreadable or no text (a
/// compiled program).
fn startup_text(f: &Path) -> Option<String> {
    let real = std::fs::canonicalize(f).ok()?;
    let bytes = crate::agent::safe_io::read(&real, STARTUP_FILE_MAX).ok()?;
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// What one shell startup file says, whoever's home it is in: see
/// [`shell_text::read`] and [`default_assignments`].
struct ShellFile {
    said: shell_text::Reading,
    defaults: Vec<(String, String)>,
}

impl ShellFile {
    /// Continued lines are joined first.
    fn read(text: &str) -> Self {
        let text = joined_lines(text);
        let mut said = shell_text::read(&text);
        let mut seen = std::collections::HashSet::new();
        said.assigned.retain(|a| seen.insert(a.clone()));
        ShellFile {
            said,
            defaults: default_assignments(&text, &[])
                .into_iter()
                .map(|(n, raw)| (n.to_string(), raw.to_string()))
                .collect(),
        }
    }
}

/// What tells that a file is still the one that was read: its place on
/// disk, its length and when it last changed. The change time moves with
/// every write and cannot be set back.
#[derive(PartialEq)]
struct FileState([i64; 7]);

impl FileState {
    fn of(f: &Path) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let m = std::fs::metadata(f).ok().filter(|m| m.is_file())?;
        Some(FileState([
            m.dev() as i64,
            m.ino() as i64,
            m.len() as i64,
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
        ]))
    }
}

/// At most this many startup files are remembered.
const SHELL_FILES_MAX: usize = 1024;

/// The startup files read so far, by their real path. The rows are built for
/// every command, and a framework with its plug-ins is a megabyte of text
/// that rarely changes.
static SHELL_FILES: parking_lot::Mutex<
    std::collections::BTreeMap<PathBuf, (FileState, Arc<ShellFile>)>,
> = parking_lot::Mutex::new(std::collections::BTreeMap::new());

/// The shell startup file `f`, read again only when it changed. None as in
/// [`startup_text`].
fn shell_file(f: &Path) -> Option<Arc<ShellFile>> {
    let real = std::fs::canonicalize(f).ok()?;
    // Looked at before the text is read, so that a change in between is seen
    // the next time.
    let state = FileState::of(&real)?;
    if let Some((then, file)) = SHELL_FILES.lock().get(&real) {
        if *then == state {
            return Some(file.clone());
        }
    }
    let file = Arc::new(ShellFile::read(&startup_text(&real)?));
    let mut files = SHELL_FILES.lock();
    if files.len() >= SHELL_FILES_MAX {
        files.clear();
    }
    files.insert(real, (state, file.clone()));
    Some(file)
}

/// At most this many entries of one folder of startup files are read.
const FOLDER_ENTRIES_MAX: usize = 64;

/// Up to [`FOLDER_ENTRIES_MAX`] entries of folder `dir`, sorted, for the
/// folders whose files a startup file sources one by one. `cut` is set when
/// the folder holds more.
fn files_in(dir: &Path, cut: &mut bool) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = rd
        .flatten()
        .take(FOLDER_ENTRIES_MAX + 1)
        .map(|e| e.path())
        .collect();
    *cut |= out.len() > FOLDER_ENTRIES_MAX;
    out.truncate(FOLDER_ENTRIES_MAX);
    out.sort();
    out
}

/// At most this many values are kept for one variable; one more stands for
/// the rest.
const MAX_VALUES: usize = 32;

/// Further variables whose value names one file a program reads when it
/// starts, as code or as settings that name programs (see
/// [`crate::programs::START_FILE_VARS`]).
const MORE_START_FILE_VARS: &[&str] = &[
    "NPM_CONFIG_USERCONFIG",
    "npm_config_userconfig",
    "STARSHIP_CONFIG",
    "WEZTERM_CONFIG_FILE",
    "FZF_DEFAULT_OPTS_FILE",
    "DYLD_INSERT_LIBRARIES",
];

/// Further variables that hold a command line some program runs (see
/// [`crate::programs::PROGRAM_VARS`]): pagers' and `less`'s filters,
/// `sudo`'s helpers.
const MORE_COMMAND_VARS: &[&str] = &[
    "MANPAGER",
    "BAT_PAGER",
    "DELTA_PAGER",
    "LESSOPEN",
    "LESSCLOSE",
    "SUDO_ASKPASS",
    "SUDO_EDITOR",
    "KUBE_EDITOR",
    "HGEDITOR",
    "SVN_EDITOR",
    "FCEDIT",
];

/// Variables that hold shell text: a hook of bash, and what fzf runs to list
/// files. Unlike the arguments of an editor or a pager, a file such a text
/// names is mostly data.
const SHELL_TEXT_VARS: &[&str] = &[
    "PROMPT_COMMAND",
    "FZF_DEFAULT_COMMAND",
    "FZF_CTRL_T_COMMAND",
    "FZF_ALT_C_COMMAND",
];

/// Options, in a variable of interpreter options, whose value is a file of
/// code: the word before the path, or what stands before it in the word.
const CODE_OPTIONS: &[&str] = &[
    "-r",
    "--require",
    "--import",
    "--loader",
    "--experimental-loader",
    "-javaagent:",
    "-agentpath:",
    "-toolexec=",
    "linker=",
    "-clinker=",
];

/// Every variable whose value names code that runs later.
fn named_code_variables() -> impl Iterator<Item = &'static str> {
    use crate::programs as vars;
    [
        vars::START_FILE_VARS,
        MORE_START_FILE_VARS,
        vars::PROGRAM_VARS,
        MORE_COMMAND_VARS,
        SHELL_TEXT_VARS,
        vars::BUILD_PROGRAM_VARS,
        vars::OPTION_VARS,
        vars::CODE_FOLDER_VARS,
    ]
    .into_iter()
    .flat_map(|l| l.iter().copied())
}

/// True when `p` is a file that can be run: executable, or a script that
/// names its interpreter.
fn is_program_file(p: &Path) -> bool {
    use std::io::Read;
    use std::os::unix::fs::PermissionsExt;
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    let mut start = [0u8; 2];
    m.is_file()
        && (m.permissions().mode() & 0o111 != 0
            || std::fs::File::open(p)
                .and_then(|mut f| f.read_exact(&mut start))
                .is_ok_and(|()| start == *b"#!"))
}

/// Folders a build of a project fills.
const BUILD_FOLDERS: &[&str] = &[
    "target",
    "build",
    ".build",
    "dist",
    "out",
    "node_modules",
    ".venv",
    "venv",
];

/// True when `p` in the project at `root` is what its builds make: a
/// compiled program, or anything in a build folder.
fn is_build_product(p: &Path, root: &Path) -> bool {
    use std::io::Read;
    let below = raw_components(p).split_off(raw_components(root).len());
    let folders = below.split_last().map(|(_, f)| f).unwrap_or_default();
    if folders.iter().any(|c| BUILD_FOLDERS.contains(&c.as_str())) {
        return true;
    }
    // How Mach-O programs start, for one processor and for several.
    let mut start = [0u8; 4];
    std::fs::metadata(p).is_ok_and(|m| m.is_file())
        && std::fs::File::open(p)
            .and_then(|mut f| f.read_exact(&mut start))
            .is_ok_and(|()| [[0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]].contains(&start))
}

/// True for an environment's `activate` script, which is made again with the
/// environment (`python3 -m venv`).
fn is_activate_script(p: &Path) -> bool {
    p.file_name()
        .is_some_and(|n| n.to_string_lossy().starts_with("activate"))
        && p.parent()
            .and_then(Path::file_name)
            .is_some_and(|n| n == "bin")
}

/// True when `p` has an ending shell startup code is kept under.
fn has_shell_ending(p: &Path) -> bool {
    p.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|e| ["sh", "zsh", "bash", "fish", "zsh-theme"].contains(&e))
}

/// A `**` in a named path is followed this many folders down.
const GLOB_DEPTH_MAX: usize = 4;
/// At most this many entries match one named glob, and at most this many
/// entries are looked at for it.
const GLOB_MATCHES_MAX: usize = 256;
const GLOB_LOOKS_MAX: usize = 8192;
/// Folders a `**` is not followed into: other programs' packages and builds.
const GLOB_SKIPS: &[&str] = &["node_modules", ".git", "target", ".venv", "site-packages"];

/// The existing entries glob path `p` matches: `*` within one name at any
/// level, `**` for any run of folders. `cut` is set when there was more
/// than is looked at.
fn glob_matches(p: &Path, cut: &mut bool) -> Vec<PathBuf> {
    let mut looks = GLOB_LOOKS_MAX;
    let mut entries = |dir: &Path, folders: bool, glob: &str, cut: &mut bool| -> Vec<PathBuf> {
        let mut out = Vec::new();
        let Ok(rd) = std::fs::read_dir(dir) else {
            return out;
        };
        for e in rd.flatten() {
            if looks == 0 {
                *cut = true;
                break;
            }
            looks -= 1;
            let name = e.file_name();
            let name = name.to_string_lossy();
            let taken = if folders {
                !GLOB_SKIPS.contains(&&*name) && e.file_type().is_ok_and(|t| t.is_dir())
            } else {
                // Like the shell's, a leading `*` leaves hidden names out.
                !(glob.starts_with('*') && name.starts_with('.'))
                    && glob_name(glob, &fold_name(&name))
            };
            if taken {
                out.push(e.path());
            }
        }
        out.sort();
        out
    };
    let mut found = vec![PathBuf::from("/")];
    for comp in raw_components(p) {
        let mut next: Vec<PathBuf> = Vec::new();
        if comp.contains("**") {
            // The folder itself and every folder below it, a few levels down.
            next.extend(found.iter().cloned());
            let mut level = found;
            for depth in 0..=GLOB_DEPTH_MAX {
                let deeper: Vec<PathBuf> = level
                    .iter()
                    .flat_map(|d| entries(d, true, "", cut))
                    .collect();
                if deeper.is_empty() {
                    break;
                }
                if depth == GLOB_DEPTH_MAX || next.len() > GLOB_MATCHES_MAX {
                    *cut = true;
                    break;
                }
                next.extend(deeper.iter().cloned());
                level = deeper;
            }
        } else if comp.contains('*') {
            let glob = fold_name(&comp);
            for dir in &found {
                next.extend(entries(dir, false, &glob, cut));
            }
        } else {
            next.extend(
                found
                    .iter()
                    .map(|d| d.join(&comp))
                    .filter(|f| std::fs::symlink_metadata(f).is_ok()),
            );
        }
        *cut |= next.len() > GLOB_MATCHES_MAX;
        next.truncate(GLOB_MATCHES_MAX);
        found = next;
        if found.is_empty() {
            break;
        }
    }
    found
}

/// The files a named startup file stands for: itself, or the entries its
/// `*` and `**` match, in whatever folder of the path they stand.
fn startup_files_named(p: &Path, cut: &mut bool) -> Vec<PathBuf> {
    if !p.to_string_lossy().contains('*') {
        return vec![p.to_path_buf()];
    }
    glob_matches(p, cut)
}

/// `p` with the glob characters `?` and `[...]` widened to `*`, so a row
/// made from it covers every name the shell's glob could match.
fn widened_glob(p: &Path) -> PathBuf {
    let mut out = String::new();
    let mut in_class = false;
    for c in p.to_string_lossy().chars() {
        match c {
            '[' if !in_class => {
                in_class = true;
                out.push('*');
            }
            ']' if in_class => in_class = false,
            _ if in_class => {}
            '?' => out.push('*'),
            c => out.push(c),
        }
    }
    PathBuf::from(out)
}

/// The account name of this user, from the password database.
fn login_name() -> Option<String> {
    // SAFETY: getuid has no preconditions; getpwuid returns a pointer to a
    // static entry or null, read at once before any other call.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_name.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr((*pw).pw_name)
            .to_str()
            .ok()
            .map(str::to_string)
    }
}

/// Values of the variables that move `runsLater` bases: the app's own
/// environment and every value the shells' startup files assign (to any
/// name, so a helper variable leads on), plus the folders zsh reads its
/// startup files from, and what those files, the variables and git's config
/// files name: the folders put on `PATH` or `fpath`, the files sourced, the
/// programs run, git's included files, hook and template folders.
struct BaseVars {
    home: Option<PathBuf>,
    /// Absolute paths each variable may hold (a `:` list split up).
    values: std::collections::BTreeMap<String, Vec<PathBuf>>,
    /// Every expanded value each variable may hold, as text.
    strings: std::collections::BTreeMap<String, Vec<String>>,
    /// `$USER` and `$LOGNAME`.
    users: Vec<String>,
    /// The file being read, for zsh's `$0`.
    current: Option<PathBuf>,
    zsh_dirs: Vec<PathBuf>,
    /// Folders put on `PATH` or `fpath`.
    path_dirs: Vec<PathBuf>,
    /// Folders interpreters are told to load modules from (`PYTHONPATH`).
    code_dirs: Vec<PathBuf>,
    /// Other folders named as program, hook or plug-in folders.
    named_dirs: Vec<PathBuf>,
    /// Files named as shell code to source, which are read in turn.
    named_files: Vec<PathBuf>,
    /// Files named as programs, or as start or config files of another kind.
    loaded_files: Vec<PathBuf>,
    /// Shell files and programs that are only likely to run: found for a
    /// name that is partly unknown, run by an alias or used to build with.
    likely_files: Vec<PathBuf>,
    /// The existing entries of each partly unknown path looked up so far.
    looked_up: std::collections::HashMap<PathBuf, Vec<PathBuf>>,
    /// More files or entries were named than are looked at, so something may
    /// be missing from the rows.
    cut_short: bool,
}

impl BaseVars {
    /// No values read yet.
    fn empty(home: Option<&Path>, zsh_dirs: Vec<PathBuf>) -> Self {
        BaseVars {
            home: home.map(Path::to_path_buf),
            values: Default::default(),
            strings: Default::default(),
            users: Vec::new(),
            current: None,
            zsh_dirs,
            path_dirs: Vec::new(),
            code_dirs: Vec::new(),
            named_dirs: Vec::new(),
            named_files: Vec::new(),
            loaded_files: Vec::new(),
            likely_files: Vec::new(),
            looked_up: Default::default(),
            cut_short: false,
        }
    }

    fn read(
        home: Option<&Path>,
        groups: &[RunsLaterGroup],
        env: &dyn Fn(&str) -> Option<OsString>,
    ) -> Self {
        let mut wanted: Vec<&str> = vec!["ZDOTDIR"];
        wanted.extend(XDG_VARS.iter().map(|(v, _)| *v));
        for name in named_code_variables() {
            wanted.push(name);
        }
        for g in groups {
            for e in &g.env {
                let name = e.split('/').next().unwrap_or(e);
                if !wanted.contains(&name) {
                    wanted.push(name);
                }
            }
        }
        let mut v = BaseVars::empty(home, home.map(Path::to_path_buf).into_iter().collect());
        for name in &wanted {
            if let Some(val) = env(name).and_then(|s| s.into_string().ok()) {
                v.add(name, &val);
            }
        }
        for u in ["USER", "LOGNAME"]
            .iter()
            .filter_map(|k| env(k).and_then(|s| s.into_string().ok()))
            .chain(login_name())
        {
            if !u.is_empty() && !u.contains('/') && !v.users.contains(&u) {
                v.users.push(u);
            }
        }
        let mut cut = false;
        let mut files: Vec<PathBuf> = SYSTEM_STARTUP_FILES.iter().map(PathBuf::from).collect();
        if let Some(h) = home {
            files.extend(HOME_STARTUP_FILES.iter().map(|f| h.join(f)));
            for d in HOME_STARTUP_FOLDERS {
                files.extend(files_in(&h.join(d), &mut cut));
            }
        }
        let mut read: std::collections::HashSet<PathBuf> = Default::default();
        // Named files already looked up on disk.
        let (mut named, mut likely) = (0, 0);
        // zsh reads the next files from the ZDOTDIR an earlier one set, and a
        // sourced file may set or source more.
        for _ in 0..6 {
            v.zsh_dirs = v.zsh_candidates();
            for d in &v.zsh_dirs {
                files.extend(ZSH_STARTUP_FILES.iter().map(|f| d.join(f)));
                for sub in ZSH_STARTUP_FOLDERS {
                    files.extend(files_in(&d.join(sub), &mut cut));
                }
            }
            v.take_named_variables();
            for f in &v.named_files[named..] {
                files.extend(startup_files_named(f, &mut cut));
            }
            files.extend(v.likely_files[likely..].iter().cloned());
            (named, likely) = (v.named_files.len(), v.likely_files.len());
            let mut fresh: Vec<PathBuf> = Vec::new();
            for f in files.drain(..) {
                if !read.contains(&f) && !fresh.contains(&f) {
                    fresh.push(f);
                }
            }
            if fresh.is_empty() {
                break;
            }
            for f in fresh {
                if read.len() >= STARTUP_FILES_READ_MAX {
                    // Only a file that is there was left unread.
                    cut |= f.is_file();
                    continue;
                }
                read.insert(f.clone());
                if let Some(text) = shell_file(&f) {
                    v.take_shell_file(&text, &f);
                }
            }
        }
        v.cut_short |= cut;
        v.zsh_dirs = v.zsh_candidates();
        v.read_system_paths();
        v.read_npm_prefix();
        v.read_git_configs(STARTUP_FILES_READ_MAX.saturating_sub(read.len()).max(16));
        v.take_named_variables();
        v
    }

    /// What one shell startup file at `file` assigns (to any name, an array
    /// element or a loop variable included), puts on `PATH`, sources and
    /// runs. Assignments are taken twice, so a helper set after its first use
    /// still counts.
    fn take_shell_file(&mut self, text: &ShellFile, file: &Path) {
        self.current = Some(file.to_path_buf());
        for _ in 0..2 {
            for (name, raw) in text.said.assigned.iter().chain(&text.defaults) {
                for val in shell_text::expand(raw, &|n| self.known(n)) {
                    self.add(name, &val);
                }
            }
        }
        self.take_reading(&text.said);
        self.current = None;
    }

    /// The folders, files and programs `said` names, as rows to be.
    fn take_reading(&mut self, said: &shell_text::Reading) {
        for raw in &said.lists {
            for val in shell_text::expand(raw, &|n| self.known(n)) {
                // An expansion may itself hold a `:`.
                for piece in val.split(':') {
                    match self.place(piece) {
                        Some((p, false)) => push_new(&mut self.path_dirs, widened_glob(&p)),
                        Some((p, true)) if !ends_in_any_name(&p) => {
                            // Not the `node_modules/.bin` of every project.
                            let home = self.home.clone();
                            for d in self.existing(&p) {
                                let free = crate::programs::unlockable(&d, home.as_deref());
                                if d.is_dir() && !free {
                                    push_new(&mut self.path_dirs, d);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        for raw in &said.folders {
            for p in self.absolute(raw) {
                push_new(&mut self.named_dirs, p);
            }
        }
        for source in &said.sources {
            for (p, unknown) in self.places(&source.raw) {
                let again = |f: &Path| source.runs != Runs::Start && is_activate_script(f);
                if unknown {
                    for f in self.existing(&p) {
                        let code = !ends_in_any_name(&p) || has_shell_ending(&f);
                        if code && f.is_file() && !again(&f) {
                            push_new(&mut self.likely_files, f);
                        }
                    }
                } else if !again(&p) {
                    let p = widened_glob(&p);
                    match source.runs {
                        Runs::Typed => push_new(&mut self.likely_files, p),
                        _ => push_new(&mut self.named_files, p),
                    }
                }
            }
        }
        for raw in &said.programs {
            for (p, unknown) in self.places(raw) {
                if !unknown {
                    self.take_program(p, false);
                } else if !ends_in_any_name(&p) {
                    for f in self.existing(&p) {
                        self.take_program(f, true);
                    }
                }
            }
        }
    }

    /// Record `p`, a file that programs run or load, unless it is a folder,
    /// a place too wide to protect or one this user cannot change anyway.
    /// `likely`: see [`BaseVars::likely_files`].
    fn take_program(&mut self, p: PathBuf, likely: bool) {
        let home = self.home.as_deref();
        let in_home = home.is_some_and(|h| path_under(&p, h));
        if too_wide_to_lock(&p, home) || p.is_dir() || !(in_home || user_can_change(&p)) {
            return;
        }
        let list = if likely {
            &mut self.likely_files
        } else {
            &mut self.loaded_files
        };
        push_new(list, p);
    }

    /// The path an expanded value names, and whether part of it is unknown (a
    /// `*` stands there). None when it names none or a device (`/dev/null`
    /// turns a setting off), or could be nearly anything in home or a folder
    /// many programs share.
    fn place(&self, val: &str) -> Option<(PathBuf, bool)> {
        let val = val.trim();
        if !val.starts_with('/') {
            return None;
        }
        if !val.contains(WILD) {
            let p = lexical_path(Path::new(val));
            return (!path_under(&p, Path::new("/dev"))).then_some((p, false));
        }
        let p = lexical_path(Path::new(&val.replace(WILD, "*")));
        let comps = raw_components(&p);
        let at = comps.iter().position(|c| c.contains('*'))?;
        let folder = comps[..at]
            .iter()
            .fold(PathBuf::from("/"), |d, c| d.join(c));
        let own = comps[at].chars().filter(|c| c.is_alphanumeric()).count();
        (own >= 3 || !too_wide_to_lock(&folder, self.home.as_deref())).then_some((p, true))
    }

    /// `raw` expanded the way a startup file's shell would: every path it
    /// may name (see [`Self::place`]).
    fn places(&self, raw: &str) -> Vec<(PathBuf, bool)> {
        let mut out = Vec::new();
        for val in shell_text::expand(raw, &|n| self.known(n)) {
            if let Some(found) = self.place(&val) {
                if !out.contains(&found) {
                    out.push(found);
                }
            }
        }
        out
    }

    /// The paths `raw` names that are fully known.
    fn absolute(&self, raw: &str) -> Vec<PathBuf> {
        self.places(raw)
            .into_iter()
            .filter_map(|(p, unknown)| (!unknown).then_some(p))
            .collect()
    }

    /// The entries there are now for partly unknown path `p`: what its name
    /// stands for is one of them.
    fn existing(&mut self, p: &Path) -> Vec<PathBuf> {
        if let Some(found) = self.looked_up.get(p) {
            return found.clone();
        }
        let found = glob_matches(p, &mut self.cut_short);
        self.looked_up.insert(p.to_path_buf(), found.clone());
        found
    }

    /// What the variables that name code say, whoever set them (a startup
    /// file or the app's own environment): start files, the command lines of
    /// editors, pagers and the like, files named in interpreter options, and
    /// the folders interpreters load modules from.
    fn take_named_variables(&mut self) {
        use crate::programs as vars;
        let values = |v: &Self, names: &[&[&str]]| -> Vec<(String, String)> {
            names
                .iter()
                .flat_map(|l| l.iter())
                .flat_map(|n| {
                    let vals = v.strings.get(*n).into_iter().flatten();
                    vals.filter(|val| !val.contains(WILD))
                        .map(|val| (n.to_string(), val.clone()))
                })
                .collect()
        };
        for (name, val) in values(self, &[vars::START_FILE_VARS, MORE_START_FILE_VARS]) {
            if let Some((p, _)) = self.place(&val) {
                // The shells read these two as startup files.
                if name == "BASH_ENV" || name == "ENV" {
                    if !p.is_dir() {
                        push_new(&mut self.named_files, p);
                    }
                } else {
                    self.take_program(p, false);
                }
            }
        }
        // `LESSOPEN` starts with `|` (and `-`) before its command line.
        for (_, val) in values(self, &[vars::PROGRAM_VARS, MORE_COMMAND_VARS]) {
            self.take_command_line(val.trim_start_matches(['|', '-', ' ']), true);
        }
        for (_, val) in values(self, &[SHELL_TEXT_VARS]) {
            self.take_command_line(&val, false);
        }
        // A compiler that is itself built in a work tree stays free there.
        for (_, val) in values(self, &[vars::BUILD_PROGRAM_VARS]) {
            if let Some((p, _)) = self.place(&val) {
                let folder = p.parent().unwrap_or(&p);
                if !crate::programs::unlockable(folder, self.home.as_deref()) {
                    self.take_program(p, true);
                }
            }
        }
        for (_, val) in values(self, &[vars::OPTION_VARS]) {
            let mut before = "";
            for word in val.split_whitespace() {
                if let Some(at) = word.find('/') {
                    let option = if at == 0 { before } else { &word[..at] };
                    let code = CODE_OPTIONS.contains(&option.to_ascii_lowercase().as_str());
                    if let Some((p, _)) = self.place(&word[at..]).filter(|_| code) {
                        self.take_program(p, false);
                    }
                }
                before = word;
            }
        }
        for (_, val) in values(self, &[vars::CODE_FOLDER_VARS]) {
            for piece in val.split(':') {
                // In an assignment `~` counts after every `:`.
                let piece = match (piece.strip_prefix("~/"), &self.home) {
                    (Some(rest), Some(h)) => h.join(rest).to_string_lossy().into_owned(),
                    _ => piece.to_string(),
                };
                if let Some((p, _)) = self.place(&piece) {
                    push_new(&mut self.code_dirs, p);
                }
            }
        }
    }

    /// What a command line held by a setting or a variable runs: what it
    /// sources and runs as shell text, a command given as an option's value
    /// (`-o ProxyCommand=~/bin/p`) and any other file in it that is a
    /// program; with `every_file`, every file it names.
    fn take_command_line(&mut self, line: &str, every_file: bool) {
        let said = shell_text::read(line);
        self.take_reading(&said);
        // A program whose path holds blanks, written without quotes.
        if let Some((p, false)) = self.place(line).filter(|(p, _)| is_program_file(p)) {
            self.take_program(p, false);
        }
        for st in shell_text::statements(line) {
            for w in &st.words {
                let (key, value) = w.split_once('=').unwrap_or(("", w));
                let runs = |p: &Path| {
                    every_file
                        || key.to_ascii_lowercase().ends_with("command")
                        || named_code_variables().any(|n| n == key)
                        || is_program_file(p)
                };
                for p in self.absolute(value) {
                    if runs(&p) {
                        self.take_program(p, false);
                    }
                }
            }
        }
    }

    /// The folders `/etc/paths` and `/etc/paths.d` put on the login `PATH`.
    fn read_system_paths(&mut self) {
        let lists = std::iter::once(PathBuf::from(SYSTEM_PATH_FILES))
            .chain(files_in(Path::new(SYSTEM_PATH_FOLDER), &mut self.cut_short));
        for f in lists {
            let Some(text) = startup_text(&f) else {
                continue;
            };
            for line in text.lines().take(256) {
                let p = Path::new(line.trim());
                if p.is_absolute() {
                    push_new(&mut self.named_dirs, lexical_path(p));
                }
            }
        }
    }

    /// The `prefix` the user's `~/.npmrc` sets, as npm's prefix variable.
    fn read_npm_prefix(&mut self) {
        let Some(text) = self
            .home
            .as_ref()
            .and_then(|h| startup_text(&h.join(".npmrc")))
        else {
            return;
        };
        for line in text.lines().take(4096) {
            let Some((k, val)) = line.split_once('=') else {
                continue;
            };
            if k.trim().eq_ignore_ascii_case("prefix") {
                for p in self.absolute(val.trim()) {
                    self.add("NPM_CONFIG_PREFIX", &p.to_string_lossy());
                }
            }
        }
    }

    /// What git's system and user config files, the ones `GIT_CONFIG_GLOBAL`
    /// and `GIT_CONFIG_SYSTEM` name and the files they include name:
    /// included files, hook and template folders, and what their command
    /// lines run.
    fn read_git_configs(&mut self, budget: usize) {
        let mut todo: Vec<PathBuf> = GIT_SYSTEM_CONFIGS.iter().map(PathBuf::from).collect();
        if let Some(h) = &self.home {
            todo.extend(GIT_HOME_CONFIGS.iter().map(|f| h.join(f)));
        }
        for x in self.values.get("XDG_CONFIG_HOME").into_iter().flatten() {
            todo.push(x.join("git/config"));
        }
        for name in ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] {
            todo.extend(self.values.get(name).into_iter().flatten().cloned());
        }
        let mut done: Vec<PathBuf> = Vec::new();
        while let Some(f) = todo.pop() {
            if done.contains(&f) {
                continue;
            }
            if done.len() >= budget {
                self.cut_short = true;
                break;
            }
            done.push(f.clone());
            let Some(text) = startup_text(&f) else {
                continue;
            };
            let (includes, folders, commands) = git_config_names(&text);
            let here = f.parent().map(Path::to_path_buf);
            // git reads a relative include path from the including file's folder.
            let included: Vec<PathBuf> = includes
                .iter()
                .flat_map(|raw| {
                    let found = self.absolute(raw);
                    if !found.is_empty() {
                        return found;
                    }
                    let rel = Path::new(raw);
                    let plain = !raw.is_empty() && !raw.starts_with(['~', '$']);
                    (plain && rel.is_relative())
                        .then(|| here.as_ref().map(|d| lexical_path(&d.join(rel))))
                        .flatten()
                        .into_iter()
                        .collect()
                })
                .collect();
            let folders: Vec<PathBuf> = folders.iter().flat_map(|r| self.absolute(r)).collect();
            for p in included {
                push_new(&mut self.loaded_files, p.clone());
                todo.push(p);
            }
            for p in folders {
                push_new(&mut self.named_dirs, p);
            }
            for line in commands {
                // A value starting with `!` is a shell command line.
                self.take_command_line(line.strip_prefix('!').unwrap_or(&line).trim(), false);
            }
        }
    }

    /// The values `name` may hold in a startup file: home, the account
    /// name, the file being read for `0`, else what was assigned, else what
    /// the shells and this Mac set. The folder lists (`PATH`) count as
    /// unknown, so only the entries a file adds to them are read.
    fn known(&self, name: &str) -> Vec<String> {
        match name {
            "HOME" => self
                .home
                .iter()
                .map(|h| h.to_string_lossy().into_owned())
                .collect(),
            "USER" | "LOGNAME" => self.users.clone(),
            "0" => self
                .current
                .iter()
                .map(|f| f.to_string_lossy().into_owned())
                .collect(),
            n if shell_text::LIST_VARS.contains(&n) => Vec::new(),
            n => match self.strings.get(n) {
                Some(vals) => vals.clone(),
                None => system_values(n),
            },
        }
    }

    /// Record that `name` may hold `value`; each absolute entry of it (a
    /// `:` list, as `GOPATH`) is a folder the variable may name. Past
    /// [`MAX_VALUES`] one more value stands for the rest: what they start
    /// with, then anything.
    fn add(&mut self, name: &str, value: &str) {
        let texts = self.strings.entry(name.to_string()).or_default();
        if !texts.iter().any(|t| t == value) {
            if texts.len() < MAX_VALUES {
                texts.push(value.to_string());
            } else {
                let start = match texts.get(MAX_VALUES) {
                    Some(rest) => shell_text::common_start(rest, value).to_string(),
                    None => value.trim_end_matches(WILD).to_string(),
                };
                texts.truncate(MAX_VALUES);
                texts.push(format!("{start}{WILD}"));
            }
        }
        for piece in value.split(':').filter(|p| !p.contains(WILD)) {
            let p = Path::new(piece.trim());
            let p = match (p.strip_prefix("~"), &self.home) {
                (Ok(rest), Some(h)) => h.join(rest),
                _ => p.to_path_buf(),
            };
            if !p.is_absolute() {
                continue;
            }
            let p = lexical_path(&p);
            let list = self.values.entry(name.to_string()).or_default();
            if list.len() < MAX_VALUES && !list.contains(&p) {
                list.push(p);
            }
        }
    }

    fn zsh_candidates(&self) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = self.home.iter().cloned().collect();
        let xdg = self
            .values
            .get("XDG_CONFIG_HOME")
            .cloned()
            .unwrap_or_default();
        let defaults = self.home.iter().map(|h| h.join(".config"));
        let more = self
            .values
            .get("ZDOTDIR")
            .into_iter()
            .flatten()
            .cloned()
            .chain(xdg.into_iter().chain(defaults).map(|c| c.join("zsh")));
        for d in more {
            if !self.too_wide(&d, true) && !out.contains(&d) {
                out.push(d);
            }
        }
        out
    }

    /// `/`, or home or a folder above it (home itself is allowed when
    /// `home_ok`): never a base a variable may move a whole-folder row to.
    fn too_wide(&self, p: &Path, home_ok: bool) -> bool {
        p.parent().is_none()
            || self
                .home
                .as_ref()
                .is_some_and(|h| h.starts_with(p) && !(home_ok && h == p))
    }

    /// The git checkout in home's hidden folders or `~/Library` that holds
    /// the sourced file `f` (a plug-in or framework clone), when there is one
    /// below home that may be kept whole.
    fn tool_checkout(&self, f: &Path) -> Option<PathBuf> {
        let h = self.home.as_ref()?;
        let rest = f.strip_prefix(h).ok()?;
        let first = rest.components().next()?.as_os_str().to_string_lossy();
        if !(first.starts_with('.') || first == "Library") {
            return None;
        }
        let shared =
            |a: &Path| a == h.as_path() || SHARED_HOME_FOLDERS.iter().any(|s| a == h.join(s));
        f.ancestors()
            .skip(1)
            .take_while(|a| a.starts_with(h) && !shared(a))
            .find(|a| a.join(".git").exists())
            .filter(|a| self.keeps_folder(a))
            .map(Path::to_path_buf)
    }

    /// A folder a startup or config file names that is kept as a whole-folder
    /// row: not too wide, and not one of home's own user folders, which hold
    /// the user's documents and projects.
    fn keeps_folder(&self, p: &Path) -> bool {
        let user_folder = self.home.as_ref().is_some_and(|h| {
            p.parent()
                .is_some_and(|d| path_under(d, h) && path_under(h, d))
                && p.file_name().is_some_and(|n| {
                    let n = fold_name(&n.to_string_lossy());
                    crate::programs::USER_FOLDERS
                        .iter()
                        .any(|u| fold_name(u) == n)
                })
        });
        !self.too_wide(p, false) && !user_folder && !shared_system_folder(p)
    }

    /// Every base folder of `g`, each with whether it is too wide to be a
    /// whole-folder row (a variable naming `/`, home or a folder above it):
    /// such a base keeps only the group's named subpaths.
    fn bases(&self, g: &RunsLaterGroup) -> Vec<(PathBuf, bool)> {
        let mut out: Vec<(PathBuf, bool)> = Vec::new();
        let push = |p: PathBuf, wide: bool, out: &mut Vec<(PathBuf, bool)>| {
            if !out.iter().any(|(q, _)| *q == p) {
                out.push((p, wide));
            }
        };
        for d in &g.dirs {
            if d == "$ZDOTDIR" {
                for z in &self.zsh_dirs {
                    push(z.clone(), false, &mut out);
                }
            } else if d == "~" {
                if let Some(h) = &self.home {
                    push(h.clone(), false, &mut out);
                }
            } else if let Some(rel) = d.strip_prefix("~/") {
                if let Some(h) = &self.home {
                    push(h.join(rel), false, &mut out);
                }
            } else if d.starts_with('/') {
                push(PathBuf::from(d), false, &mut out);
            }
        }
        for e in &g.env {
            let (name, sub) = e.split_once('/').unwrap_or((e, ""));
            for v in self.values.get(name).into_iter().flatten() {
                let base = if sub.is_empty() {
                    v.clone()
                } else {
                    v.join(sub)
                };
                let wide = self.too_wide(&base, false);
                push(base, wide, &mut out);
            }
        }
        out
    }

    /// `full`, a path under `~/.config`, `~/.cache`, `~/.local/share` or
    /// `~/.local/state`, under each other folder the matching XDG variable
    /// names, where the tools that honour it look instead.
    fn xdg_twins(&self, full: &Path) -> Vec<PathBuf> {
        let Some(h) = &self.home else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (var, default) in XDG_VARS {
            let Ok(rest) = full.strip_prefix(h.join(default)) else {
                continue;
            };
            if rest.as_os_str().is_empty() {
                continue;
            }
            for x in self.values.get(*var).into_iter().flatten() {
                if *x != h.join(default) && !self.too_wide(x, false) {
                    out.push(x.join(rest));
                }
            }
        }
        out
    }

    /// The folders inside home, below it and outside its hidden entries and
    /// `~/Library`, that an XDG variable names: tools keep their settings,
    /// plug-ins and state there as they would in `~/.config` and the others.
    fn moved_settings_folders(&self) -> Vec<PathBuf> {
        let Some(h) = &self.home else {
            return Vec::new();
        };
        let mut out: Vec<PathBuf> = Vec::new();
        for (var, _) in XDG_VARS {
            for x in self.values.get(*var).into_iter().flatten() {
                if !path_under(x, h) {
                    continue;
                }
                let first = x
                    .components()
                    .skip(h.components().count())
                    .find_map(|c| match c {
                        std::path::Component::Normal(n) => Some(fold_name(&n.to_string_lossy())),
                        _ => None,
                    });
                let Some(first) = first else {
                    continue;
                };
                if first.starts_with('.') || first == "library" || out.contains(x) {
                    continue;
                }
                out.push(x.clone());
            }
        }
        out
    }
}

/// The values the shells and this Mac give `name` when no startup file sets
/// it: the Mac's name, the system's and the processor's, the user's number
/// and Homebrew's folder.
fn system_values(name: &str) -> Vec<String> {
    match name {
        "HOST" | "HOSTNAME" => {
            let full = host_name().unwrap_or_default();
            let short = full.split('.').next().unwrap_or_default().to_string();
            if short == full {
                vec![full]
            } else {
                vec![full, short]
            }
        }
        "OSTYPE" => vec![format!("darwin{WILD}")],
        "CPUTYPE" | "HOSTTYPE" => vec!["arm64".into()],
        // SAFETY: getuid has no preconditions and cannot fail.
        "UID" | "EUID" => vec![unsafe { libc::getuid() }.to_string()],
        "HOMEBREW_PREFIX" => vec!["/opt/homebrew".into(), "/usr/local".into()],
        _ => Vec::new(),
    }
}

/// This Mac's name on the network, as `hostname` prints it.
fn host_name() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is valid for its whole length, which is passed.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return None;
    }
    std::ffi::CStr::from_bytes_until_nul(&buf)
        .ok()?
        .to_str()
        .ok()
        .map(str::to_string)
}

/// True when the last name of partly unknown path `p` could be any.
fn ends_in_any_name(p: &Path) -> bool {
    p.file_name().is_some_and(|n| n == "*")
}

/// Folders in home that many tools share, never kept whole for one of them.
const SHARED_HOME_FOLDERS: &[&str] = &[
    ".config",
    ".cache",
    ".local",
    ".local/share",
    ".local/state",
    "Library",
    "Library/Application Support",
    "Library/Caches",
    "Library/Preferences",
];

/// System folders caged children never write in, whatever was chosen.
const SYSTEM_FOLDERS: &[&str] = &[
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/private",
    "/etc",
    "/var",
    "/tmp",
    "/dev",
    "/cores",
    "/Library",
    "/Applications",
    "/opt",
    "/nix",
];

/// Folders that only hold other folders of many owners.
const CONTAINER_FOLDERS: &[&str] = &["/Volumes", "/Users"];

/// Why caged children may not write in `dir` (as a folder the person added,
/// or with `project` as the workspace, which may hold protected entries that
/// stay refused), or None when they may. Refused: `/`, home or a folder above
/// it, system folders, folders many tools share in home, app settings, and a
/// folder that is, lies inside or (unless `project`) holds a protected entry.
pub fn cage_write_refusal(
    dir: &Path,
    home: Option<&Path>,
    rows: &ProtectedRows,
    project: bool,
) -> Option<String> {
    if !dir.is_absolute() {
        return Some("it is not a full path".into());
    }
    let dir = &without_data_volume_prefix(dir);
    if dir.parent().is_none() {
        return Some("it is the whole disk".into());
    }
    if home.is_some_and(|h| path_under(h, dir)) {
        return Some(
            "it is the home folder or holds it, where your settings and startup files are".into(),
        );
    }
    let same = |a: &Path, b: &Path| path_under(a, b) && path_under(b, a);
    let in_home = home.is_some_and(|h| path_under(dir, h));
    if !in_home
        && (SYSTEM_FOLDERS.iter().any(|f| path_under(dir, Path::new(f)))
            || CONTAINER_FOLDERS.iter().any(|f| same(dir, Path::new(f))))
    {
        return Some("it is a system folder".into());
    }
    if let Some(h) = home {
        if SHARED_HOME_FOLDERS.iter().any(|f| same(dir, &h.join(f)))
            || rows.settings_areas.iter().any(|f| same(dir, f))
        {
            return Some("many apps and tools keep their settings there".into());
        }
        if path_under(dir, &h.join("Library/Preferences")) {
            return Some("apps keep their settings there".into());
        }
    }
    if rows.cage_blocks_write(dir) {
        return Some(
            "it is protected: programs outside the sandbox later run or load what is in it".into(),
        );
    }
    if !project {
        if let Some(inside) = rows.rows_inside(dir).first() {
            return Some(format!(
                "it holds a protected entry ({inside}) that programs outside the sandbox later \
                 run or load; choose a folder inside it that does not"
            ));
        }
    }
    None
}

/// The manifest's tool caches in `home` that caged children may write, with
/// whether each is a single file: those that are not, or are not inside, a
/// protected entry and hold none but the ones they name. Named as spelled
/// under `home`, so a cache replaced by a link stays refused where it leads.
pub fn tool_cache_places(home: &Path, rows: &ProtectedRows) -> Vec<(PathBuf, bool)> {
    let declared = |globs: &[String], rel: &str| {
        let rel: Vec<String> = rel.split('/').map(fold_name).collect();
        globs.iter().any(|g| {
            let g: Vec<String> = g.split('/').map(fold_name).collect();
            g.len() <= rel.len() && g.iter().zip(&rel).all(|(p, n)| glob_name(p, n))
        })
    };
    manifest()
        .cage_writes
        .tool_caches
        .iter()
        .filter_map(|c| {
            let p = home.join(&c.path);
            if rows.cage_blocks_write(&p) {
                return None;
            }
            let held = rows.rows_inside(&p);
            if held.iter().any(|r| !declared(&c.rows_inside, r)) {
                return None;
            }
            Some((p, c.file))
        })
        .collect()
}

/// Folders in or beside the tool caches, relative to home, whose contents a
/// tool starts or loads on its own without checking them again: packages a
/// launcher installed, downloaded browsers, apps and toolchains, tool and
/// hook environments, and a tool's own compiled code. Caged children write in
/// none of them, whatever the `toolCaches` list says (the tests here and in
/// `agent::shell` check each one against the list and in a real sandbox).
#[cfg(test)]
pub(crate) const RUNNABLE_CACHE_FOLDERS: &[&str] = &[
    ".npm/_npx",
    "Library/Caches/pnpm/dlx",
    ".cache/uv/environments-v2",
    "Library/Caches/deno/npm",
    "Library/Caches/deno/gen",
    "Library/Caches/Homebrew/bootsnap",
    "Library/Caches/ms-playwright",
    ".cache/puppeteer",
    "Library/Caches/Cypress",
    "Library/Caches/electron",
    "Library/Caches/electron-builder",
    "Library/Caches/Coursier/arc",
    "Library/Caches/Coursier/jvm",
    ".gradle/wrapper/dists",
    "go/pkg/mod/golang.org/toolchain@v0.0.1-go1.24.0.darwin-arm64",
    "go/pkg/mod/cache/download/golang.org/toolchain",
    ".sbt/boot",
    ".konan",
    ".bun/install/global",
    ".bun/bin",
    ".cache/pre-commit",
    ".cache/node/corepack",
    "Library/Caches/pypoetry/virtualenvs",
    ".local/share/uv/tools",
    ".local/pipx",
    ".pub-cache/bin",
    ".cargo/bin",
    ".rustup/toolchains",
    ".m2/wrapper/dists",
];

/// The folder the user chose for the agent to work in, when it is a
/// project: not home or a folder above it, and not in home's hidden folders
/// or `~/Library`, where tools keep what they run.
fn agent_project_root(home: Option<&Path>) -> Option<PathBuf> {
    let root = PathBuf::from(crate::agent::get_workspace_root()?);
    let root = without_data_volume_prefix(&root);
    // `/` is no project.
    root.parent()?;
    if let Some(h) = home {
        if path_under(h, &root) {
            return None;
        }
        if let Ok(rest) = root.strip_prefix(h) {
            let first = rest.components().next()?.as_os_str().to_string_lossy();
            if first.starts_with('.') || fold_name(&first) == "library" {
                return None;
            }
        }
    }
    Some(root)
}

/// Entries this many levels below a protected folder are looked at for links.
const LINK_SCAN_DEPTH: usize = 2;
/// At most this many entries of one protected folder, and of all of them,
/// are looked at.
const LINK_SCAN_PER_FOLDER: usize = 1024;
const LINK_SCAN_MAX: usize = 40_000;
const LINK_SCAN_THREADS: usize = 8;

/// Folders outside home that every user and program shares.
const SHARED_SYSTEM_FOLDERS: &[&str] = &[
    "/tmp",
    "/var",
    "/var/tmp",
    "/private",
    "/private/tmp",
    "/private/var",
    "/private/var/tmp",
    "/Users",
    "/Users/Shared",
    "/Volumes",
];

/// True when `p` is one of [`SHARED_SYSTEM_FOLDERS`], a user's temporary or
/// cache folder (`/var/folders/xx/yyyy/T`) or a folder above one: where
/// every command's temporary files go.
fn shared_system_folder(p: &Path) -> bool {
    let same = |f: &&str| path_under(p, Path::new(f)) && path_under(Path::new(f), p);
    SHARED_SYSTEM_FOLDERS.iter().any(same)
        || ["/var/folders", "/private/var/folders"].iter().any(|f| {
            p.strip_prefix(f)
                .is_ok_and(|rest| rest.components().count() <= 3)
        })
}

/// `p` cannot be locked for one tool's sake: `/`, home or a folder above it,
/// one of home's own user folders or a folder many tools share.
fn too_wide_to_lock(p: &Path, home: Option<&Path>) -> bool {
    if p.parent().is_none() || shared_system_folder(p) {
        return true;
    }
    let Some(h) = home else {
        return false;
    };
    if path_under(h, p) {
        return true;
    }
    let Ok(rest) = p.strip_prefix(h) else {
        return false;
    };
    let rest = rest.to_string_lossy();
    let folded = fold_name(&rest);
    crate::programs::USER_FOLDERS
        .iter()
        .chain(SHARED_HOME_FOLDERS)
        .any(|u| fold_name(u) == folded)
}

/// True when `p` lies in home's hidden folders or `~/Library` (where tools
/// install themselves), or outside home.
fn in_tool_area(p: &Path, home: Option<&Path>) -> bool {
    let Some(h) = home else {
        return true;
    };
    let Ok(rest) = p.strip_prefix(h) else {
        return !path_under(p, h);
    };
    rest.components().next().is_some_and(|c| {
        let c = c.as_os_str().to_string_lossy();
        c.starts_with('.') || fold_name(&c) == "library"
    })
}

/// True when this user could change `p`: it, or the folder it would be
/// made in, is writable.
fn user_can_change(p: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let writable = |d: &Path| {
        std::ffi::CString::new(d.as_os_str().as_bytes())
            // SAFETY: a valid NUL-terminated path.
            .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK) } == 0)
    };
    writable(p)
        || p.ancestors()
            .skip(1)
            .find(|a| std::fs::symlink_metadata(a).is_ok())
            .is_some_and(writable)
}

/// The links inside protected folders and where they lead: each one's real
/// target, unless already protected, with the links on the way. For the
/// folders the shells search for programs, also the code each entry runs
/// (its interpreter, environment or package) and the install folder a link
/// leads into, where those lie in a tool's own folders. What lies in the
/// project the user chose for the agent stays writable: it is that
/// project's own code and build output.
struct LinkScan<'a> {
    home: Option<&'a Path>,
    rows: &'a ProtectedRows,
    /// The write and `sandboxDeny` rows of `rows`.
    row_set: RowSet,
    project: Option<&'a Path>,
}

/// One folder to scan, with everything below it that is protected with it.
struct ScanRoot {
    dir: PathBuf,
    /// The protected folder it belongs to.
    base: PathBuf,
    /// The shells search it for programs.
    program: bool,
}

/// What a scan found.
#[derive(Default)]
struct Links {
    /// Where the links lead, and the code of programs.
    targets: Vec<PathBuf>,
    /// The links on the way.
    passed: Vec<PathBuf>,
    /// How many entries were looked at.
    seen: usize,
}

/// Folders known to be, or not to be, links.
type Linked = std::collections::HashMap<PathBuf, bool>;

impl<'a> LinkScan<'a> {
    fn new(home: Option<&'a Path>, rows: &'a ProtectedRows, project: Option<&'a Path>) -> Self {
        LinkScan {
            home,
            rows,
            row_set: RowSet::of(rows.write.iter().chain(&rows.sandbox_deny)),
            project,
        }
    }

    /// True when a folder between `base` and `p` (both lexical) is a link,
    /// so `p` may lead elsewhere.
    fn has_link_above(linked: &mut Linked, p: &Path, base: &Path) -> bool {
        for a in p.ancestors().skip(1) {
            if !a.starts_with(base) || a == base {
                return false;
            }
            let link = *linked.entry(a.to_path_buf()).or_insert_with(|| {
                std::fs::symlink_metadata(a).is_ok_and(|m| m.file_type().is_symlink())
            });
            if link {
                return true;
            }
        }
        false
    }

    /// Scan the program folders `programs`, then every other protected
    /// folder and the folders the patterns cover. Only program folders in
    /// home have their programs' code looked up: the shared prefixes are
    /// protected whole, with the code their programs load.
    ///
    /// This runs before every command, and a package manager's folders hold
    /// thousands of links, so several threads share the folders. The result
    /// is the same whichever thread is faster.
    fn run(&self, programs: &[PathBuf]) -> Links {
        let threads = std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(LINK_SCAN_THREADS);
        self.run_on(threads, programs)
    }

    fn run_on(&self, threads: usize, programs: &[PathBuf]) -> Links {
        let home = self.home;
        let is_program = |d: &Path| {
            home.is_some_and(|h| d.starts_with(h))
                && (programs.iter().any(|p| p == d)
                    || d.file_name()
                        .is_some_and(|n| ["bin", "sbin", "shims"].contains(&&*n.to_string_lossy())))
        };
        let mut roots: Vec<ScanRoot> = Vec::new();
        for r in self.rows.write.iter().chain(&self.rows.sandbox_deny) {
            if std::fs::symlink_metadata(r).is_ok_and(|m| m.is_dir()) {
                roots.push(ScanRoot {
                    dir: r.clone(),
                    base: r.clone(),
                    program: is_program(r),
                });
            }
        }
        for pat in &self.rows.startup_code {
            let base: PathBuf = pat
                .raw
                .iter()
                .take_while(|c| !c.contains('*'))
                .fold(PathBuf::from("/"), |p, c| p.join(c));
            for dir in pat.existing() {
                let Ok(rd) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for e in rd.flatten().take(LINK_SCAN_PER_FOLDER) {
                    let p = e.path();
                    if pat.covers(&p) && e.file_type().is_ok_and(|t| t.is_dir()) {
                        roots.push(ScanRoot {
                            program: is_program(&p),
                            dir: p,
                            base: base.clone(),
                        });
                    }
                }
            }
        }
        // Program folders first, so the limit covers them; each folder once.
        roots.sort_by_key(|r| !r.program);
        let mut known = std::collections::HashSet::new();
        roots.retain(|r| known.insert(r.dir.clone()));

        use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
        let next = AtomicUsize::new(0);
        let looked_at = AtomicUsize::new(0);
        let work = || {
            let mut linked = Linked::new();
            let mut mine = Vec::new();
            while looked_at.load(Relaxed) < LINK_SCAN_MAX {
                let i = next.fetch_add(1, Relaxed);
                let Some(root) = roots.get(i) else {
                    break;
                };
                let found = self.scan(root, &mut linked);
                looked_at.fetch_add(found.seen, Relaxed);
                mine.push((i, found));
            }
            mine
        };
        let mut found: Vec<(usize, Links)> = std::thread::scope(|s| {
            let others: Vec<_> = (1..threads).map(|_| s.spawn(work)).collect();
            let mut all = work();
            for t in others {
                all.extend(t.join().unwrap_or_else(|e| std::panic::resume_unwind(e)));
            }
            all
        });
        found.sort_by_key(|(i, _)| *i);
        // Folders are handed out in order, so the ones up to the limit are
        // always all here; what a faster thread did beyond it is left out.
        let mut out = Links::default();
        for (_, one) in found {
            if out.seen >= LINK_SCAN_MAX {
                break;
            }
            out.seen += one.seen;
            for t in one.targets {
                push_new(&mut out.targets, t);
            }
            for l in one.passed {
                push_new(&mut out.passed, l);
            }
        }
        out
    }

    fn scan(&self, root: &ScanRoot, linked: &mut Linked) -> Links {
        let mut out = Links::default();
        let mut todo = vec![(root.dir.clone(), 0usize)];
        while let Some((dir, depth)) = todo.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for e in rd.flatten() {
                if out.seen >= LINK_SCAN_PER_FOLDER {
                    return out;
                }
                out.seen += 1;
                let Ok(kind) = e.file_type() else {
                    continue;
                };
                let p = e.path();
                if kind.is_symlink() {
                    self.follow(&p, root, linked, &mut out);
                } else if root.program && kind.is_file() {
                    self.code_of(&p, &mut out);
                } else if kind.is_dir() && !root.program && depth + 1 < LINK_SCAN_DEPTH {
                    todo.push((p, depth + 1));
                }
            }
        }
        out
    }

    /// The link `p` in the protected folder `root`.
    fn follow(&self, p: &Path, root: &ScanRoot, linked: &mut Linked, out: &mut Links) {
        // One step that stays inside the protected folder needs no more.
        if let Ok(to) = std::fs::read_link(p) {
            let lexical = lexical_path(&p.parent().unwrap_or(p).join(&to));
            if lexical.starts_with(&root.base)
                && !Self::has_link_above(linked, &lexical, &root.base)
            {
                return;
            }
        }
        let (real, passed) = link_chain(p);
        for l in passed {
            if l != p && !self.is_protected(&l) {
                push_new(&mut out.passed, l);
            }
        }
        self.keep(real.clone(), out);
        if root.program {
            if let Some(dir) = real.parent().filter(|d| in_tool_area(d, self.home)) {
                self.keep(dir.to_path_buf(), out);
            }
            self.code_of(p, out);
        }
    }

    /// The code the program at `p` runs, where it lies in a tool's folders.
    fn code_of(&self, p: &Path, out: &mut Links) {
        for f in crate::programs::code_folders(p, self.home) {
            if in_tool_area(&f, self.home) {
                self.keep(f, out);
            }
        }
    }

    fn keep(&self, p: PathBuf, out: &mut Links) {
        let in_project = self.project.is_some_and(|r| path_under(&p, r));
        if !in_project
            && !too_wide_to_lock(&p, self.home)
            && !self.is_protected(&p)
            && user_can_change(&p)
        {
            push_new(&mut out.targets, p);
        }
    }

    /// [`ProtectedRows::cage_blocks_write`], quick enough to ask for each of
    /// the thousands of links in a package manager's folders.
    fn is_protected(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        let comps = folded_components(p);
        self.row_set.holds(&comps, true)
            || self
                .rows
                .startup_code
                .iter()
                .any(|f| f.covers_folded(&comps))
            || self
                .rows
                .links
                .iter()
                .any(|l| path_under(p, l) && path_under(l, p))
            || self.rows.has_protected_name(p)
            || manifest().in_cage_protected_dir(p)
    }
}

/// The single names of the `anywhere` groups, folded: protected in every
/// folder.
pub fn names_anywhere() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for g in manifest().runs_later.groups.iter().filter(|g| g.anywhere) {
        for p in g.paths.iter().filter(|p| !p.is_empty() && !p.contains('/')) {
            let f = fold_name(p);
            if !out.contains(&f) {
                out.push(f);
            }
        }
    }
    out
}

/// Push `p` unless `list` holds it.
fn push_new(list: &mut Vec<PathBuf>, p: PathBuf) {
    if !list.contains(&p) {
        list.push(p);
    }
}

/// True when inventory path `rel` covers every entry of its base (`""` or
/// a leading `*`), so a base too wide to lock whole keeps none of it.
fn covers_whole_base(rel: &str) -> bool {
    rel.is_empty() || rel.split('/').next() == Some("*")
}

/// Glob entries sharing a folder and exceptions, as `(folder, names,
/// except)`, before they become one pattern each.
type GlobAcc = Vec<(Vec<String>, Vec<String>, Vec<String>)>;

/// The `runsLater` inventory as absolute rows for one home folder.
#[derive(Default)]
struct RunsLaterRows {
    read: Vec<PathBuf>,
    write: Vec<PathBuf>,
    sandbox_deny: Vec<PathBuf>,
    globs: Vec<StartupCodeFolder>,
    /// Folders the shells search for programs, whose entries' targets and
    /// code are protected with them.
    program_dirs: Vec<PathBuf>,
    /// See [`ProtectedRows::settings_areas`].
    settings_areas: Vec<PathBuf>,
}

/// Says once in the log that the startup files name more than is read.
fn note_cut_short() {
    static SAID: std::sync::Once = std::sync::Once::new();
    SAID.call_once(|| {
        tracing::warn!(
            "the shell startup and git config files name more files or folder entries than are \
             read ({STARTUP_FILES_READ_MAX} files, {FOLDER_ENTRIES_MAX} of one startup folder, \
             {GLOB_MATCHES_MAX} for one pattern); what the rest source or put on PATH is not \
             write-protected"
        );
    });
}

impl RunsLaterRows {
    fn expand(
        home: Option<&Path>,
        env: &dyn Fn(&str) -> Option<OsString>,
        project: Option<&Path>,
    ) -> Self {
        let groups = &manifest().runs_later.groups;
        let vars = BaseVars::read(home, groups, env);
        let mut rows = RunsLaterRows::default();
        let mut globs: GlobAcc = Vec::new();
        for g in groups {
            for (base, wide) in vars.bases(g) {
                for rel in &g.paths {
                    if wide && covers_whole_base(rel) {
                        continue;
                    }
                    let full = if rel.is_empty() {
                        base.clone()
                    } else {
                        base.join(rel)
                    };
                    for p in std::iter::once(full.clone()).chain(vars.xdg_twins(&full)) {
                        rows.add(p, g, &mut globs);
                    }
                }
            }
        }
        // What the startup and git config files themselves name. A folder
        // on PATH inside the project the user chose for the agent holds that
        // project's own build output, which its builds must replace.
        let named = RunsLaterGroup::default();
        let in_project = |d: &Path| project.is_some_and(|r| path_under(d, r));
        let holds_project = |d: &Path| project.is_some_and(|r| path_under(r, d));
        for d in &vars.path_dirs {
            if vars.keeps_folder(d) && !in_project(d) && !holds_project(d) {
                rows.add(d.clone(), &named, &mut globs);
                rows.program_dirs.push(d.clone());
            }
        }
        // Folders of modules are mostly source folders the user works in,
        // which stay free; those of installed tools in home are protected.
        for d in &vars.code_dirs {
            let installed = home.is_some_and(|h| path_under(d, h)) && in_tool_area(d, home);
            if installed && vars.keeps_folder(d) && !in_project(d) {
                rows.add(d.clone(), &named, &mut globs);
            }
        }
        for d in &vars.named_dirs {
            if vars.keeps_folder(d) {
                rows.add(d.clone(), &named, &mut globs);
            }
        }
        for f in &vars.named_files {
            if vars.too_wide(f, false) {
                continue;
            }
            // A recursive glob covers its whole folder; where that is or holds
            // the chosen project, only the files it matches.
            let comps = raw_components(f);
            if let Some(i) = comps.iter().position(|c| c.contains("**")) {
                let dir = comps[..i].iter().fold(PathBuf::from("/"), |p, c| p.join(c));
                if in_project(&dir) || holds_project(&dir) {
                    for m in glob_matches(f, &mut false) {
                        rows.add(m, &named, &mut globs);
                    }
                    continue;
                }
                if vars.keeps_folder(&dir) {
                    rows.add(dir, &named, &mut globs);
                    continue;
                }
            }
            rows.add(f.clone(), &named, &mut globs);
            // A file sourced from a tool's checkout (a plug-in, a framework)
            // sources the rest of that checkout.
            if let Some(root) = vars.tool_checkout(f) {
                rows.add(root, &named, &mut globs);
            }
        }
        // Inside the project, what only may run is left free, and so are the
        // programs its builds make, like the folders there on `PATH`.
        let made = |f: &Path| project.is_some_and(|r| in_project(f) && is_build_product(f, r));
        let loaded = vars.loaded_files.iter().filter(|f| !made(f));
        let likely = vars.likely_files.iter().filter(|f| !in_project(f));
        for f in loaded.chain(likely) {
            if !vars.too_wide(f, false) {
                rows.add(f.clone(), &named, &mut globs);
            }
        }
        if vars.cut_short {
            note_cut_short();
        }
        rows.globs = globs
            .into_iter()
            .map(|(folder, names, except)| StartupCodeFolder::new(folder, &names, &except))
            .collect();
        rows.settings_areas = vars.moved_settings_folders();
        rows
    }

    /// One row of group `g`: a plain path, or a pattern when a name holds `*`.
    fn add(&mut self, full: PathBuf, g: &RunsLaterGroup, globs: &mut GlobAcc) {
        let mut comps = raw_components(&full);
        if !comps.iter().any(|c| c.contains('*')) {
            self.write.push(full.clone());
            if g.read {
                self.read.push(full.clone());
            }
            if g.sandbox_deny {
                self.sandbox_deny.push(full);
            }
            return;
        }
        let Some(name) = comps.pop() else {
            return;
        };
        match globs
            .iter_mut()
            .find(|(f, _, x)| *f == comps && *x == g.except)
        {
            Some((_, names, _)) if names.contains(&name) => {}
            Some((_, names, _)) => names.push(name),
            None => globs.push((comps, vec![name], g.except.clone())),
        }
    }
}

/// The protected rows inside `home` and the folders above every startup-code
/// pattern that holds no `*` (`~/.jupyter`), from the manifest alone: what
/// the shell's pre-made folders are chosen from.
pub fn rows_in_home(home: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let m = manifest();
    let project = agent_project_root(Some(home));
    let later = RunsLaterRows::expand(Some(home), &|k| std::env::var_os(k), project.as_deref());
    let rows: Vec<PathBuf> = m
        .home_write()
        .chain(m.home_sandbox_deny())
        .map(|r| home.join(r))
        .chain(later.write)
        .filter(|r| r.starts_with(home))
        .collect();
    let mut levels = Vec::new();
    for f in &later.globs {
        let mut level = PathBuf::from("/");
        for c in f.raw.iter().take_while(|c| !c.contains('*')) {
            level.push(c);
            if level.starts_with(home) && level != home {
                levels.push(level.clone());
            }
        }
    }
    (rows, levels)
}

/// True when `key` moves an inventory base, so its value decides where the
/// protected files of a tool are: `HOME`, `ZDOTDIR`, the XDG folders and
/// every `env` variable of a `runsLater` group (`RUSTUP_HOME`, `CARGO_HOME`).
pub fn is_base_variable(key: &str) -> bool {
    key == "HOME"
        || key == "ZDOTDIR"
        || XDG_VARS.iter().any(|(v, _)| *v == key)
        || manifest()
            .runs_later
            .groups
            .iter()
            .any(|g| g.env.iter().any(|e| e.split('/').next() == Some(key)))
}

/// True when `value` is a place the inventory already protects what base
/// variable `key` moves: its default (home for `HOME`, the XDG defaults, the
/// folders zsh reads its startup files from for `ZDOTDIR`, a group's own
/// base folders), or a value of `key` that the app's environment or the
/// startup files set and the rows were made for.
pub fn is_inventoried_base(key: &str, value: &Path) -> bool {
    let home = dirs::home_dir();
    let groups = &manifest().runs_later.groups;
    let vars = BaseVars::read(home.as_deref(), groups, &|k| std::env::var_os(k));
    let same = |a: &Path| path_under(value, a) && path_under(a, value);
    let mut known: Vec<PathBuf> = vars.values.get(key).cloned().unwrap_or_default();
    if let Some(h) = &home {
        match key {
            "HOME" => known.push(h.clone()),
            "ZDOTDIR" => known.extend(vars.zsh_dirs.iter().cloned()),
            _ => {}
        }
        if let Some((_, d)) = XDG_VARS.iter().find(|(v, _)| *v == key) {
            known.push(h.join(d));
        }
    }
    for g in groups.iter().filter(|g| g.env.iter().any(|e| e == key)) {
        let defaults = BaseVars::empty(home.as_deref(), vars.zsh_dirs.clone());
        known.extend(defaults.bases(g).into_iter().map(|(b, _)| b));
    }
    known.iter().any(|k| same(k))
}

/// Folders whose code a program named `name` runs, from the `runsLater`
/// groups that list it as a dispatcher (the toolchains behind rustup's
/// proxies). Empty for other names.
pub fn dispatched_folders(name: &str, home: Option<&Path>) -> Vec<PathBuf> {
    let groups = &manifest().runs_later.groups;
    let folded = fold_name(name);
    let listed: Vec<&RunsLaterGroup> = groups
        .iter()
        .filter(|g| g.dispatchers.iter().any(|d| fold_name(d) == folded))
        .collect();
    if listed.is_empty() {
        return Vec::new();
    }
    let vars = BaseVars::read(home, groups, &|k| std::env::var_os(k));
    listed
        .into_iter()
        .flat_map(|g| vars.bases(g))
        .map(|(b, _)| b)
        .collect()
}

impl ProtectedRows {
    pub fn for_home(home: Option<&Path>) -> Self {
        Self::for_home_with_env(home, &|k| std::env::var_os(k))
    }

    /// [`Self::for_home`] with the app's environment read through `env`.
    pub fn for_home_with_env(home: Option<&Path>, env: &dyn Fn(&str) -> Option<OsString>) -> Self {
        Self::for_home_in_project(home, env, agent_project_root(home).as_deref())
    }

    /// [`Self::for_home_with_env`] with `project` as the folder the user
    /// chose for the agent.
    fn for_home_in_project(
        home: Option<&Path>,
        env: &dyn Fn(&str) -> Option<OsString>,
        project: Option<&Path>,
    ) -> Self {
        #[cfg(test)]
        ROWS_BUILT.with(|n| n.set(n.get() + 1));
        let m = manifest();
        let later = RunsLaterRows::expand(home, env, project);
        let in_home = |rel: &str| home.map(|h| h.join(rel));
        let mut links = Vec::new();
        let read = rows_and_real_locations(
            m.absolute_read()
                .map(PathBuf::from)
                .chain(m.home_read().filter_map(in_home))
                .chain(later.read.iter().cloned())
                .collect(),
            &mut links,
        );
        // Folders the programs the app runs outside the sandbox load code from.
        let runtime = crate::programs::runtime_folders(home);
        let write = rows_and_real_locations(
            m.absolute_write()
                .map(PathBuf::from)
                .chain(runtime)
                .chain(m.home_write().filter_map(in_home))
                .chain(later.write.iter().cloned())
                .collect(),
            &mut links,
        );
        let sandbox_deny = rows_and_real_locations(
            m.absolute_sandbox_deny()
                .map(PathBuf::from)
                .chain(m.home_sandbox_deny().filter_map(in_home))
                .chain(later.sandbox_deny.iter().cloned())
                .collect(),
            &mut links,
        );
        let mut write = write;
        let mut sandbox_deny = sandbox_deny;
        let mut startup_code = Vec::new();
        for pat in later.globs {
            for dir in pat.existing() {
                let (real, passed) = link_chain(&dir);
                if real != dir {
                    startup_code.push(StartupCodeFolder::new(
                        raw_components(&real),
                        &pat.raw_names,
                        &pat.raw_except,
                    ));
                    for l in passed {
                        if !links.contains(&l) {
                            links.push(l);
                        }
                    }
                }
            }
            startup_code.push(pat);
        }
        // Writing through a link inside a protected folder changes the file
        // it leads to, which the sandbox judges where it really is.
        let partial = ProtectedRows {
            write: write.clone(),
            sandbox_deny: sandbox_deny.clone(),
            startup_code: startup_code.clone(),
            ..Default::default()
        };
        let Links {
            targets, passed, ..
        } = LinkScan::new(home, &partial, project).run(&later.program_dirs);
        for t in rows_and_real_locations(targets, &mut links) {
            push_new(&mut write, t);
        }
        for l in passed {
            push_new(&mut links, l);
        }
        // Each rule costs the sandbox time to load: drop rows another row or
        // pattern already covers.
        prune_covered(&mut write, &startup_code);
        prune_covered(&mut sandbox_deny, &[]);
        let settings_areas = rows_and_real_locations(later.settings_areas.clone(), &mut links);
        ProtectedRows {
            settings_areas,
            read,
            write,
            sandbox_deny,
            links,
            startup_code,
            name_suffixes: m
                .runs_later
                .name_suffixes
                .iter()
                .map(|s| fold_name(s))
                .collect(),
            names_anywhere: names_anywhere(),
        }
    }

    /// Read gate: a protected row or a credential file name.
    pub fn blocks_read(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.read.iter().any(|r| path_under(p, r)) || manifest().is_credential_basename(p)
    }

    /// [`Self::blocks_write`] for a new project settings file (`.env`), which
    /// a person may allow the agent to create: every rule but the one about
    /// credential file names.
    pub fn blocks_new_env_file(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.read.iter().any(|r| path_under(p, r))
            || manifest().in_write_protected_dir(p)
            || self.cage_blocks_write(p)
    }

    /// Write gate: everything the read gate blocks, `.git` folders, and
    /// everything the shell cage denies ([`Self::cage_blocks_write`]).
    pub fn blocks_write(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.blocks_read(p) || manifest().in_write_protected_dir(p) || self.cage_blocks_write(p)
    }

    /// What the shell cage's profile denies reading as well as writing: the
    /// `sandboxDeny` rows.
    pub fn cage_blocks_read(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.sandbox_deny.iter().any(|r| path_under(p, r))
    }

    /// What the shell cage's profile denies writing wherever the workspace
    /// and the other writable places are, and only that: every write and
    /// `sandboxDeny` row, the links on the way to a row, startup-code
    /// entries, entries with a protected name or ending and the cage's
    /// protected folder names (`.froglips`). Credential names and `.git`
    /// folders are refused by the file tools only, so they do not count here.
    pub fn cage_blocks_write(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.write
            .iter()
            .chain(&self.sandbox_deny)
            .any(|r| path_under(p, r))
            || self
                .links
                .iter()
                .any(|l| path_under(p, l) && path_under(l, p))
            || self.startup_code.iter().any(|f| f.covers(p))
            || self.has_protected_name(p)
            || manifest().in_cage_protected_dir(p)
    }

    /// The protected entries strictly inside `dir`: rows and links, and the
    /// startup-code patterns whose folder is `dir` or inside it, each as a
    /// path relative to `dir` (patterns with their `*`).
    pub fn rows_inside(&self, dir: &Path) -> Vec<String> {
        let dir = &without_data_volume_prefix(dir);
        let depth = dir.components().count();
        let rel = |p: &Path| -> String {
            p.components()
                .skip(depth)
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        };
        let mut out: Vec<String> = self
            .write
            .iter()
            .chain(&self.sandbox_deny)
            .chain(&self.links)
            .filter(|r| path_under(r, dir) && !path_under(dir, r))
            .map(|r| rel(r))
            .collect();
        let folded = folded_components(dir);
        for f in &self.startup_code {
            let inside = f.folder.len() >= folded.len()
                && f.folder.iter().zip(&folded).all(|(g, c)| glob_name(g, c));
            if !inside {
                continue;
            }
            let base = f.raw[folded.len()..].join("/");
            for n in &f.raw_names {
                out.push(if base.is_empty() {
                    n.clone()
                } else {
                    format!("{base}/{n}")
                });
            }
        }
        out
    }

    /// True when `p` is, or is inside, an entry whose folded name ends with
    /// one of [`Self::name_suffixes`] or matches [`Self::names_anywhere`].
    pub fn has_protected_name(&self, p: &Path) -> bool {
        p.components().any(|c| {
            let Component::Normal(n) = c else {
                return false;
            };
            let name = fold_name(&n.to_string_lossy());
            self.name_suffixes
                .iter()
                .any(|s| name.ends_with(s.as_str()))
                || self.names_anywhere.iter().any(|g| glob_name(g, &name))
        })
    }

    /// True when every entry directly in `dir` is protected by a pattern
    /// (pnpm's home): the folder itself is fixed like a folder above a row,
    /// and only the names the pattern leaves out stay writable.
    pub fn guards_every_entry_of(&self, dir: &Path) -> bool {
        let dir = folded_components(&without_data_volume_prefix(dir));
        self.startup_code.iter().any(|f| {
            f.names.iter().any(|n| n == "*")
                && f.folder.len() == dir.len()
                && f.folder.iter().zip(&dir).all(|(g, c)| g == c)
        })
    }

    /// Write rows and links on the way to them that lie strictly inside `dir`.
    pub fn inside<'a>(&'a self, dir: &'a Path) -> impl Iterator<Item = &'a PathBuf> + 'a {
        self.write
            .iter()
            .chain(&self.links)
            .filter(move |r| path_under(r, dir) && !path_under(dir, r))
    }

    /// True when `dir` is a startup-code folder or a folder above one inside
    /// home, so moving a folder there could bring code that runs on start.
    pub fn holds_startup_code(&self, dir: &Path) -> bool {
        let dir = &without_data_volume_prefix(dir);
        self.startup_code.iter().any(|f| f.is_level(dir))
    }
}

#[cfg(test)]
thread_local! {
    /// Row sets built on this thread, for tests of which callers reuse them.
    pub(crate) static ROWS_BUILT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// How long [`protected_rows`] reuses its answer before looking at the disk
/// again for links the user added.
const ROWS_REFRESH: Duration = Duration::from_secs(2);

/// When the rows were built, the home and the chosen project they are for,
/// and the rows.
type CachedRows = (Instant, [Option<PathBuf>; 2], Arc<ProtectedRows>);
static ROWS: parking_lot::Mutex<Option<CachedRows>> = parking_lot::Mutex::new(None);

/// [`ProtectedRows`] for the current home folder and the project the user
/// chose for the agent.
pub fn protected_rows() -> Arc<ProtectedRows> {
    let home = dirs::home_dir();
    let project = agent_project_root(home.as_deref());
    let mut cached = ROWS.lock();
    if let Some((at, [h, p], rows)) = cached.as_ref() {
        if at.elapsed() < ROWS_REFRESH && *h == home && *p == project {
            return rows.clone();
        }
    }
    let rows = Arc::new(ProtectedRows::for_home_in_project(
        home.as_deref(),
        &|k| std::env::var_os(k),
        project.as_deref(),
    ));
    *cached = Some((Instant::now(), [home, project], rows.clone()));
    rows
}

/// One protected-path entry. `path` is either a literal absolute path
/// (`ProtectedPaths::absolute`) or a path relative to `$HOME`
/// (`ProtectedPaths::home_relative`).
#[derive(Debug, Clone, Deserialize)]
pub struct ProtectedPath {
    pub path: String,
    /// Blocked from the agent read gate (read_file / list_dir / search_files).
    #[serde(default)]
    pub read: bool,
    /// Blocked from the agent write gate AND the renderer IPC write/read-src
    /// gate. Invariant: true wherever `read` is true.
    #[serde(default)]
    pub write: bool,
    /// Denied (file-read* file-write*) inside the run_shell/run_code Seatbelt
    /// cage. Consumed by `agent::shell`.
    #[serde(default, rename = "sandboxDeny")]
    pub sandbox_deny: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProtectedPaths {
    pub absolute: Vec<ProtectedPath>,
    #[serde(rename = "homeRelative")]
    pub home_relative: Vec<ProtectedPath>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WriteProtectedDirNames {
    pub names: Vec<String>,
    /// The names whose contents the shell cage also refuses writing.
    #[serde(default)]
    pub cage: Vec<String>,
}

/// Where caged children may write besides the workspace, the temporary
/// folders, the devices and the folders the person added (see the
/// manifest's `cageWrites._doc`).
#[derive(Debug, Clone, Deserialize)]
pub struct CageWrites {
    #[serde(rename = "toolCaches")]
    pub tool_caches: Vec<ToolCache>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToolCache {
    /// Relative to home.
    pub path: String,
    /// A single file rather than a folder.
    #[serde(default)]
    pub file: bool,
    /// Protected entries inside it, relative to it (`*` within one name),
    /// which stay refused.
    #[serde(default, rename = "rowsInside")]
    pub rows_inside: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CredentialBasenames {
    /// Folded `starts_with` matches (e.g. `.env` catches `.env.local`).
    pub prefixes: Vec<String>,
    /// Folded `ends_with` matches (e.g. `_history`, `.p12`).
    #[serde(default)]
    pub suffixes: Vec<String>,
    /// Folded full-equality matches.
    pub exact: Vec<String>,
}

/// What programs outside the shell cage later run, source or load, in
/// groups that share base folders (see the manifest's `runsLater._doc`).
#[derive(Debug, Clone, Deserialize)]
pub struct RunsLater {
    pub groups: Vec<RunsLaterGroup>,
    /// Name endings protected wherever an entry so named is (`.zwc`).
    #[serde(default, rename = "nameSuffixes")]
    pub name_suffixes: Vec<String>,
    /// Inventory names the renderer's risk badge asks for at any depth
    /// (read there; a test here keeps them inventory names).
    #[cfg_attr(not(test), allow(dead_code))]
    #[serde(default, rename = "anyDepth")]
    pub any_depth: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RunsLaterGroup {
    /// `~`, `~/rel`, an absolute folder (`*` within a name), or `$ZDOTDIR`.
    #[serde(default)]
    pub dirs: Vec<String>,
    /// Variables naming a further base: `VAR` or `VAR/sub`.
    #[serde(default)]
    pub env: Vec<String>,
    /// Relative to each base; `""` is the base itself.
    pub paths: Vec<String>,
    /// Names a `*` entry does not cover.
    #[serde(default)]
    pub except: Vec<String>,
    #[serde(default)]
    pub read: bool,
    #[serde(default, rename = "sandboxDeny")]
    pub sandbox_deny: bool,
    /// Program names whose copy runs code from the bases.
    #[serde(default)]
    pub dispatchers: Vec<String>,
    /// The group's single names are write-protected in every folder, as the
    /// folder its tool reads them from can be any.
    #[serde(default)]
    pub anywhere: bool,
}

/// One injection role-framing token shared by the Rust scanner and the TS
/// fence. `token` is the literal sequence; `name` is the human-readable label
/// the scanner surfaces in its warning header. Consumed by
/// `agent::injection_scan`.
#[derive(Debug, Clone, Deserialize)]
pub struct InjectionRoleToken {
    pub token: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InjectionRoleTokens {
    pub tokens: Vec<InjectionRoleToken>,
}

/// Credential shapes shared by the Rust redactor (`redact.rs`) and the TS
/// redactor (`src/lib/secret-redact.ts`).
#[derive(Debug, Clone, Deserialize)]
pub struct SecretPatterns {
    #[serde(rename = "minTokenBody")]
    pub min_token_body: usize,
    #[serde(rename = "tokenPrefixes")]
    pub token_prefixes: Vec<String>,
    #[serde(rename = "tokenShapes")]
    pub token_shapes: Vec<String>,
    #[serde(rename = "secretNameWords")]
    pub secret_name_words: Vec<String>,
    #[serde(rename = "nameExemptSuffixes")]
    pub name_exempt_suffixes: Vec<String>,
    #[serde(rename = "nameExemptWords", default)]
    pub name_exempt_words: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SecurityManifest {
    #[serde(rename = "protectedPaths")]
    pub protected_paths: ProtectedPaths,
    /// Folder names whose contents the write gates refuse, wherever the folder
    /// is. Lowercase.
    #[serde(rename = "writeProtectedDirNames")]
    pub write_protected_dir_names: WriteProtectedDirNames,
    #[serde(rename = "credentialBasenames")]
    pub credential_basenames: CredentialBasenames,
    #[serde(rename = "injectionRoleTokens")]
    pub injection_role_tokens: InjectionRoleTokens,
    #[serde(rename = "runsLater")]
    pub runs_later: RunsLater,
    #[serde(rename = "secretPatterns")]
    pub secret_patterns: SecretPatterns,
    #[serde(rename = "cageWrites")]
    pub cage_writes: CageWrites,
}

/// Raw manifest text, baked into the binary at compile time.
const MANIFEST_JSON: &str = include_str!("../security-manifest.json");

static MANIFEST: OnceLock<SecurityManifest> = OnceLock::new();

/// The parsed manifest. Parse failure is a developer error (the JSON is a
/// checked-in literal validated by tests), so we panic-fast at first use rather
/// than silently degrading the security gates to "allow everything".
#[allow(
    clippy::expect_used,
    reason = "built in and tested; going on without it would allow everything"
)]
pub fn manifest() -> &'static SecurityManifest {
    MANIFEST.get_or_init(|| {
        serde_json::from_str(MANIFEST_JSON).expect("security-manifest.json must parse")
    })
}

impl SecurityManifest {
    /// Absolute literal paths blocked for read.
    pub fn absolute_read(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .absolute
            .iter()
            .filter(|e| e.read)
            .map(|e| e.path.as_str())
    }

    /// Absolute literal paths blocked for write (the write gate's absolute set).
    pub fn absolute_write(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .absolute
            .iter()
            .filter(|e| e.write)
            .map(|e| e.path.as_str())
    }

    /// `$HOME`-relative subpaths blocked for read.
    pub fn home_read(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .home_relative
            .iter()
            .filter(|e| e.read)
            .map(|e| e.path.as_str())
    }

    /// `$HOME`-relative subpaths blocked for write.
    pub fn home_write(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .home_relative
            .iter()
            .filter(|e| e.write)
            .map(|e| e.path.as_str())
    }

    /// True when `p` is, or is inside, a folder whose name is write-protected
    /// (`.git`). Compared the way macOS file systems do: without case, and
    /// without the invisible characters HFS+ ignores in names.
    pub fn in_write_protected_dir(&self, p: &Path) -> bool {
        p.components().any(|c| {
            let Component::Normal(name) = c else {
                return false;
            };
            let folded = fold_name(&name.to_string_lossy());
            self.write_protected_dir_names.names.contains(&folded)
        })
    }

    /// True when `p` is, or is inside, a folder whose name the shell cage
    /// refuses writing in (`.froglips`), compared as
    /// [`Self::in_write_protected_dir`] does.
    pub fn in_cage_protected_dir(&self, p: &Path) -> bool {
        p.components().any(|c| {
            let Component::Normal(name) = c else {
                return false;
            };
            let folded = fold_name(&name.to_string_lossy());
            self.write_protected_dir_names.cage.contains(&folded)
        })
    }

    /// True when the file name of `p` matches a credential name rule, after
    /// [`fold_name`]. Shared by the agent gates and the renderer IPC gate.
    pub fn is_credential_basename(&self, p: &Path) -> bool {
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        let folded = fold_name(name);
        let cb = &self.credential_basenames;
        cb.prefixes.iter().any(|x| folded.starts_with(x.as_str()))
            || cb.suffixes.iter().any(|x| folded.ends_with(x.as_str()))
            || cb.exact.contains(&folded)
    }

    /// The credential name rules as file-name globs (`.env*`, `*.p12`,
    /// `credentials`), for programs that skip files by name. Glob characters
    /// in a rule are escaped. With `any_case`, each ASCII letter becomes a
    /// `[xX]` class for programs that match case-sensitively.
    pub fn credential_name_globs(&self, any_case: bool) -> Vec<String> {
        let lit = |s: &str| -> String {
            s.chars()
                .flat_map(|c| match c {
                    '*' | '?' | '[' | ']' | '\\' => vec!['\\', c],
                    c if any_case && c.is_ascii_alphabetic() => {
                        vec!['[', c.to_ascii_lowercase(), c.to_ascii_uppercase(), ']']
                    }
                    c => vec![c],
                })
                .collect()
        };
        let cb = &self.credential_basenames;
        cb.prefixes
            .iter()
            .map(|p| format!("{}*", lit(p)))
            .chain(cb.suffixes.iter().map(|s| format!("*{}", lit(s))))
            .chain(cb.exact.iter().map(|e| lit(e)))
            .collect()
    }

    /// `$HOME`-relative subpaths the Seatbelt cage denies for shell children.
    pub fn home_sandbox_deny(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .home_relative
            .iter()
            .filter(|e| e.sandbox_deny)
            .map(|e| e.path.as_str())
    }

    /// Absolute literal paths the Seatbelt cage denies for shell children.
    /// Only the truly-sensitive root credential stores (system Keychain, sudo
    /// state) are flagged — `/etc` deliberately stays readable so builds can
    /// read hosts/resolv.conf/ssl certs.
    pub fn absolute_sandbox_deny(&self) -> impl Iterator<Item = &str> {
        self.protected_paths
            .absolute
            .iter()
            .filter(|e| e.sandbox_deny)
            .map(|e| e.path.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_parses() {
        let m = manifest();
        assert!(!m.protected_paths.absolute.is_empty());
        assert!(!m.protected_paths.home_relative.is_empty());
        assert!(!m.injection_role_tokens.tokens.is_empty());
        assert!(!m.credential_basenames.prefixes.is_empty());
    }

    #[test]
    fn project_policy_folders_are_write_protected_at_any_depth() {
        let m = manifest();
        let hit = |p: &str| m.in_write_protected_dir(std::path::Path::new(p));
        for p in [
            "/w/repo/.froglips",
            "/w/repo/.froglips/policy.json",
            "/w/a/b/.FROGLIPS/.trusted",
        ] {
            assert!(hit(p), "{p}");
        }
        for p in [
            "/w/repo/.froglips-notes.md",
            "/w/repo/froglips/policy.json",
            "/w/repo/.froglipsrc",
        ] {
            assert!(!hit(p), "{p}");
        }
    }

    #[test]
    fn git_folders_are_write_protected_at_any_depth() {
        let m = manifest();
        let hit = |p: &str| m.in_write_protected_dir(std::path::Path::new(p));
        for p in [
            "/w/repo/.git",
            "/w/repo/.git/config",
            "/w/a/b/.GIT/hooks/pre-commit",
            "/w/repo/.g\u{200c}it/info/attributes",
        ] {
            assert!(hit(p), "{p}");
        }
        for p in [
            "/w/repo/.gitignore",
            "/w/repo/.gitattributes",
            "/w/repo/.github/workflows/ci.yml",
            "/w/my.git/README",
            "/w/git/config",
        ] {
            assert!(!hit(p), "{p}");
        }
    }

    #[test]
    fn folding_matches_every_spelling_macos_treats_as_the_same_name() {
        for (a, b) in [
            (".zſhenv", ".zshenv"),
            (".ZSHRC", ".zshrc"),
            ("\u{212A}ube", "kube"),
            (".con\u{FB01}g", ".config"),
            (".g\u{200C}it", ".git"),
            ("Stra\u{DF}e", "strasse"),
            ("Cafe\u{301}", "caf\u{E9}"),
            (".pgpa\u{1E9E}", ".pgpass"),
            (".\u{1E9E}h", ".ssh"),
        ] {
            assert_eq!(fold_name(a), fold_name(b), "{a} vs {b}");
        }
        assert_ne!(fold_name(".zshrc"), fold_name(".zshrc2"));
        assert!(path_under(
            Path::new("/Users/u/.\u{17F}\u{17F}h/id_ed25519"),
            Path::new("/Users/u/.ssh")
        ));
        assert!(path_under(
            Path::new("/Users/U/.SSH"),
            Path::new("/Users/u/.ssh")
        ));
        assert!(!path_under(
            Path::new("/Users/u/.sshx"),
            Path::new("/Users/u/.ssh")
        ));
        assert!(!path_under(
            Path::new("/Users/u"),
            Path::new("/Users/u/.ssh")
        ));
    }

    #[test]
    fn folding_agrees_with_the_cross_language_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../name-folding-fixture.json")).unwrap();
        for c in fixture["cases"].as_array().unwrap() {
            let (name, want) = (c["name"].as_str().unwrap(), c["folded"].as_str().unwrap());
            assert_eq!(fold_name(name), want, "{name:?}");
        }
    }

    #[test]
    fn lookalike_hidden_names_are_flagged_and_ordinary_names_are_not() {
        for n in [
            ".zſhenv",
            ".ba\u{17F}hrc",
            ".\u{212A}ube",
            ".zsh\u{200D}rc",
            ".pgpa\u{1E9E}",
        ] {
            assert!(is_lookalike_hidden_name(n), "{n}");
        }
        for n in [
            ".zshenv",
            "Straße.txt",
            "caf\u{E9}.md",
            ".caf\u{E9}",
            "notes.txt",
        ] {
            assert!(!is_lookalike_hidden_name(n), "{n}");
        }
    }

    #[test]
    fn credential_names_match_prefix_suffix_and_exact_rules_after_folding() {
        let m = manifest();
        let hit = |n: &str| m.is_credential_basename(Path::new("/w").join(n).as_path());
        for n in [
            ".env",
            ".ENV.local",
            "credentials",
            "credentials.toml",
            "Credentials.tfrc.json",
            ".git-credentials",
            ".npmrc",
            ".pgpass",
            "id_ed25519",
            "id_rsa.pub",
            ".zsh_history",
            "cert.P12",
            "AuthKey_ABC.p8",
            "vault.kdbx",
            ".pgpa\u{17F}\u{17F}",
        ] {
            assert!(hit(n), "{n}");
        }
        assert!(hit(".e\u{FEFF}nv"));
        for n in [
            "README.md",
            "identity.rs",
            "id_card.png",
            "history.md",
            "env.ts",
            "keys.json",
        ] {
            assert!(!hit(n), "{n}");
        }
    }

    #[test]
    fn a_link_scan_finds_the_same_on_one_thread_and_on_many() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        let mut rows = ProtectedRows::default();
        for f in 0..60 {
            let dir = home.join(format!(".tool{f}/plugins"));
            std::fs::create_dir_all(dir.join("inner")).unwrap();
            for l in 0..5 {
                let to = home.join(format!(".store/{}", (f * 7 + l) % 90));
                std::fs::create_dir_all(&to).unwrap();
                symlink(&to, dir.join(format!("l{l}"))).unwrap();
                symlink(
                    home.join(format!(".tool{f}/plugins/l{l}")),
                    dir.join(format!("inner/m{l}")),
                )
                .unwrap();
            }
            rows.write.push(dir);
        }
        let scan = LinkScan::new(Some(&home), &rows, None);
        let one = scan.run_on(1, &[]);
        assert_eq!(one.targets.len(), 90);
        assert!(one.seen > 600);
        for _ in 0..5 {
            let many = scan.run_on(8, &[]);
            assert_eq!(
                (&many.targets, &many.passed, many.seen),
                (&one.targets, &one.passed, one.seen)
            );
        }
    }

    #[test]
    fn link_chain_follows_links_on_the_way_even_dangling_ones() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("dotfiles/config")).unwrap();
        symlink(root.join("dotfiles/config"), root.join(".config")).unwrap();
        symlink("dotfiles/zshrc", root.join(".zshrc")).unwrap();
        symlink("../elsewhere/x", root.join("dotfiles/up")).unwrap();
        symlink(root.join("loop"), root.join("loop")).unwrap();
        let real = |p: &str| link_chain(&root.join(p)).0;
        assert_eq!(
            real(".config/git/config"),
            root.join("dotfiles/config/git/config")
        );
        // The target does not exist yet; a write would create it there.
        assert_eq!(real(".zshrc"), root.join("dotfiles/zshrc"));
        assert_eq!(real("dotfiles/up/y"), root.join("elsewhere/x/y"));
        assert_eq!(
            link_chain(&root.join("plain/file")),
            (root.join("plain/file"), vec![])
        );
        // A link loop ends instead of spinning.
        let _ = link_chain(&root.join("loop/x"));
    }

    #[test]
    fn link_chain_lists_every_link_it_passes_through() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let h = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(h.join("store/dotfiles")).unwrap();
        symlink("dotfiles/zshrc", h.join(".zshrc")).unwrap();
        symlink(h.join("store/dotfiles"), h.join("dotfiles")).unwrap();
        let (real, links) = link_chain(&h.join(".zshrc"));
        assert_eq!(real, h.join("store/dotfiles/zshrc"));
        assert_eq!(links, vec![h.join(".zshrc"), h.join("dotfiles")]);
    }

    #[test]
    fn links_in_the_middle_of_a_row_chain_are_protected_but_what_they_hold_is_not() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let h = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(h.join("store/dotfiles")).unwrap();
        std::fs::write(h.join("store/dotfiles/zshrc"), "").unwrap();
        symlink("dotfiles/zshrc", h.join(".zshrc")).unwrap();
        symlink(h.join("store/dotfiles"), h.join("dotfiles")).unwrap();
        let rows = ProtectedRows::for_home(Some(&h));
        assert!(rows.links.contains(&h.join("dotfiles")));
        assert!(rows.blocks_write(&h.join("dotfiles")));
        assert!(rows.blocks_write(&h.join("DOTFILES")));
        assert!(rows.blocks_write(&h.join("store/dotfiles/zshrc")));
        assert!(rows.inside(&h).any(|r| r == &h.join("dotfiles")));
        // Other files reached through the link stay ordinary.
        assert!(!rows.blocks_write(&h.join("dotfiles/README.md")));
        assert!(!rows.blocks_write(&h.join("store/dotfiles/README.md")));
    }

    /// The Python user site is protected whole: every Python outside an
    /// environment imports from it ahead of its own packages. A project's
    /// own site-packages is not.
    #[test]
    fn python_user_site_is_protected_whole() {
        let rows = ProtectedRows::for_home(Some(Path::new("/Users/u")));
        let w = |p: &str| rows.blocks_write(Path::new(p));
        for p in [
            "/Users/u/Library/Python/3.9/lib/python/site-packages/evil.pth",
            "/Users/u/Library/Python/3.12/lib/python/site-packages/EVIL.PTH",
            "/Users/u/library/python/3.12/lib/python/site-packages/usercustomize.py",
            "/Users/u/Library/Python/3.9/lib/python/site-packages/usercustomize/__init__.py",
            "/Users/u/Library/Python/3.9/lib/python/site-packages/sitecustomize.cpython-39-darwin.so",
            "/Users/u/.local/lib/python3.12/site-packages/x.pth",
            "/Users/u/.jupyter/jupyter_server_config.py",
            "/Users/u/.psqlrc",
            "/Users/u/.julia/config/startup.jl",
            "/Users/u/.config/powershell/Microsoft.PowerShell_profile.ps1",
            "/Users/u/.zshrc.d/10-path.zsh",
            // The user site's program folder is on the user's PATH.
            "/Users/u/Library/Python/3.9/bin/flask",
            // Any module there may be imported in place of another one, as
            // one a protected .pth line imports.
            "/Users/u/Library/Python/3.9/lib/python/site-packages/requests/__init__.py",
            "/Users/u/Library/Python/3.9/lib/python/site-packages/_distutils_hack/__init__.py",
            "/Users/u/.local/lib/python3.12/site-packages/a/b.pth",
            "/Users/u/.local/lib/libtool.dylib",
            "/Users/u/Library/Python/3.14",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "/Users/u/.jupyter/lab/user-settings/x.json",
            "/Users/u/project/site-packages/x.pth",
            "/Users/u/project/.venv/lib/python3.12/site-packages/x/__init__.py",
        ] {
            assert!(!w(p), "{p}");
        }
        // PYTHONUSERBASE moves it.
        let env = |k: &str| (k == "PYTHONUSERBASE").then(|| OsString::from("/srv/pyuser"));
        let moved = ProtectedRows::for_home_with_env(Some(Path::new("/Users/u")), &env);
        assert!(moved.blocks_write(Path::new("/srv/pyuser/lib/python/site-packages/x.py")));
        assert!(moved.blocks_write(Path::new("/srv/pyuser/bin/x")));
        assert!(!moved.blocks_write(Path::new("/srv/pyuser/notes.txt")));
    }

    /// No tool cache is, lies in or opens up one of the folders whose
    /// contents a tool starts or loads on its own, and the caches builds fill
    /// are still there.
    #[test]
    fn no_tool_cache_holds_what_runs_on_its_own() {
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home_with_env(Some(home), &|_| None);
        let kept = tool_cache_places(home, &rows);
        let written = |p: &Path| {
            kept.iter().any(|(c, file)| match file {
                true => p == c,
                false => path_under(p, c),
            }) && !rows.cage_blocks_write(p)
        };
        for rel in RUNNABLE_CACHE_FOLDERS {
            let folder = home.join(rel);
            for p in [folder.clone(), folder.join("pkg/bin/tool")] {
                assert!(!written(&p), "{rel}: {}", p.display());
            }
            for c in &manifest().cage_writes.tool_caches {
                assert!(
                    !path_under(&home.join(&c.path), &folder),
                    "{rel}: {}",
                    c.path
                );
            }
        }
        for rel in [
            ".cargo/registry/src/x/lib.rs",
            "Library/Caches/pip/http/x",
            "Library/Caches/go-build/ab/x",
            "Library/Caches/pnpm/metadata/x.json",
            "Library/Caches/Coursier/v1/https/x.jar",
            "Library/Caches/node-gyp/22.0.0/include/node/node.h",
        ] {
            assert!(written(&home.join(rel)), "{rel}");
        }
    }

    /// The folders Node falls back to for a missing package are protected in
    /// home and above the app's own folder, not in projects.
    #[test]
    fn node_fallback_module_folders_are_protected_in_home_only() {
        let rows = ProtectedRows::for_home(Some(Path::new("/Users/u")));
        let w = |p: &str| rows.blocks_write(Path::new(p));
        for p in [
            "/Users/u/node_modules/supports-color/index.js",
            "/Users/u/NODE_MODULES",
            "/Users/u/.node_modules/x.js",
            "/Users/u/.node_libraries/x/index.js",
            "/Users/u/Library/node_modules/x/index.js",
            "/Users/u/Library/Application Support/node_modules/x/index.js",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "/Users/u/proj/node_modules/x/index.js",
            "/Users/u/Documents/app/node_modules/.bin/x",
            "/Users/u/node_modules_old/x.js",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    #[test]
    fn data_volume_spelling_is_folded_onto_the_firmlinked_one() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(home.join("Documents")).unwrap();
        let long = Path::new("/System/Volumes/Data").join(home.strip_prefix("/").unwrap());
        if !long.exists() {
            return;
        }
        assert_eq!(
            without_data_volume_prefix(&long.join("x/y")),
            home.join("x/y")
        );
        assert_eq!(
            without_data_volume_prefix(Path::new("/SYSTEM/Volumes/data/private/etc/hosts")),
            PathBuf::from("/private/etc/hosts")
        );
        // Not firmlinked, or not that volume: unchanged.
        for p in [
            "/System/Volumes/Data",
            "/System/Volumes/Preboot/x",
            "/Users/u/f",
        ] {
            assert_eq!(without_data_volume_prefix(Path::new(p)), PathBuf::from(p));
        }
        let rows = ProtectedRows::for_home(Some(&home));
        assert!(rows.blocks_read(&long.join(".local-llm-app/secrets.json")));
        assert!(rows.blocks_write(&long.join(".zshrc")));
        assert!(rows.blocks_read(Path::new("/System/Volumes/Data/private/etc/hosts")));
        assert!(!rows.blocks_write(&long.join("Documents/notes.txt")));
    }

    #[test]
    fn rows_reached_through_a_link_are_protected_where_they_really_are() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(home.join("dotfiles")).unwrap();
        std::fs::write(home.join("dotfiles/zshrc"), "").unwrap();
        symlink(home.join("dotfiles/zshrc"), home.join(".zshrc")).unwrap();
        symlink(home.join("dotfiles/ssh"), home.join(".ssh")).unwrap();
        let rows = ProtectedRows::for_home(Some(&home));
        assert!(rows.blocks_write(&home.join("dotfiles/zshrc")));
        assert!(rows.blocks_read(&home.join("dotfiles/ssh/config")));
        assert!(rows.sandbox_deny.contains(&home.join("dotfiles/ssh")));
        // Neighbours of the linked file stay ordinary.
        assert!(!rows.blocks_write(&home.join("dotfiles/README.md")));
        assert!(!rows.blocks_write(&home.join("notes.txt")));
    }

    #[test]
    fn rows_inside_a_folder_are_listed_for_move_checks() {
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home(Some(home));
        let inside = |d: &str| rows.inside(Path::new(d)).count();
        assert!(inside("/Users/u/.cargo") > 0);
        assert!(inside("/Users/u/.CARGO") > 0);
        assert!(inside("/Users/u/Library/Application Support/Google") > 0);
        assert!(inside("/Users/u") > 0);
        // A protected row itself holds nothing further down that counts.
        assert_eq!(inside("/Users/u/.zshrc"), 0);
        assert_eq!(inside("/Users/u/projects/app"), 0);
        assert_eq!(inside("/Users/u/.cargo-tools"), 0);
    }

    /// What a move's destination is judged by, without the real home: the
    /// file tools' placement check runs only where its folders exist.
    #[test]
    fn move_destinations_see_startup_code_and_protected_rows_below_them() {
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home(Some(home));
        let support = home.join("Library/Application Support");
        // Android Studio's settings run as code when the editor starts.
        assert!(rows.holds_startup_code(&support.join("Google")));
        assert!(rows.holds_startup_code(&support));
        // iTerm2's Scripts folder is a protected row, not a pattern.
        let iterm = support.join("iTerm2");
        assert!(!rows.holds_startup_code(&iterm));
        assert!(rows.inside(&iterm).count() > 0);
        let new = support.join("froglips-test-new-folder");
        assert!(!rows.holds_startup_code(&new));
        assert_eq!(rows.inside(&new).count(), 0);
        // A version folder of the Python user site holds startup code, and
        // the whole user site is protected besides.
        let python = home.join("Library/Python/3.77");
        assert!(rows.holds_startup_code(&python));
        assert!(rows.blocks_write(&python));
    }

    fn no_env(_: &str) -> Option<OsString> {
        None
    }

    #[test]
    fn everything_that_runs_outside_the_cage_later_is_write_protected() {
        let rows = ProtectedRows::for_home_with_env(Some(Path::new("/Users/u")), &no_env);
        let w = |p: &str| rows.blocks_write(Path::new(p));
        for p in [
            // zsh completion dumps, compiled forms, prompt caches, prezto.
            "/Users/u/.zcompdump",
            "/Users/u/.zcompdump-host-5.9",
            "/Users/u/.zcompdump-host-5.9.zwc",
            "/Users/u/.cache/p10k-instant-prompt-u.zsh",
            "/Users/u/.cache/p10k-dump-u.zsh",
            "/Users/u/.cache/prezto/zcompdump",
            "/Users/u/.cache/zsh/zcompcache/x",
            "/Users/u/.zpreztorc",
            "/Users/u/.zsh_plugins.zsh",
            "/Users/u/.config/sheldon/plugins.toml",
            "/Users/u/.zgenom/init.zsh",
            "/Users/u/Library/Caches/antidote/x/plugin.zsh",
            // zsh's XDG startup folder.
            "/Users/u/.config/zsh/.zshrc",
            "/Users/u/.config/zsh/.zcompdump",
            "/Users/u/.config/zsh/functions/f",
            // Build tools, editors, folder hooks.
            "/Users/u/.gradle/init.gradle.kts",
            "/Users/u/.gradle/init.gradle",
            "/Users/u/.mavenrc",
            "/Users/u/.antrc",
            "/Users/u/.sbt/1.0/global.sbt",
            "/Users/u/.sbt/1.0/plugins/plugins.sbt",
            "/Users/u/.lein/profiles.clj",
            "/Users/u/.local/share/nvim/site/plugin/x.lua",
            "/Users/u/.local/share/nvim/lazy/x/init.lua",
            "/Users/u/.local/share/direnv/allow/abc",
            "/Users/u/.local/state/mise/trusted-configs/x",
            // Toolchains behind launchers.
            "/Users/u/.rustup/settings.toml",
            "/Users/u/.rustup/toolchains/stable-aarch64-apple-darwin/bin/rustc",
            "/Users/u/.nvm/versions/node/v20.11.0/bin/node",
            "/Users/u/.nvm/alias/default",
            "/Users/u/.pyenv/shims/python",
            "/Users/u/.pyenv/pyenv.d/exec/x.bash",
            "/Users/u/.volta/bin/node",
            "/Users/u/.volta/tools/image/node/20/bin/node",
            "/Users/u/.local/pipx/venvs/black/bin/black",
            "/Users/u/.local/share/uv/tools/ruff/bin/ruff",
            "/Users/u/go/bin/gopls",
            "/Users/u/go/pkg/mod/golang.org/toolchain@v0.0.1-go1.23.0.darwin-arm64/bin/go",
            "/Users/u/.bun/bin/x",
            "/Users/u/.deno/bin/x",
            "/Users/u/miniconda3/bin/conda",
            "/Users/u/Library/pnpm/x",
            // Caches a launcher runs packages from.
            "/Users/u/.npm/_npx/0a/node_modules/x/index.js",
            "/Users/u/Library/Caches/pnpm/dlx/x",
            // Program folders and apps.
            "/opt/homebrew/bin/git",
            "/opt/homebrew/sbin/x",
            "/opt/homebrew/new-folder/x",
            "/opt/homebrew/share/zsh/site-functions/_x",
            "/opt/homebrew/Cellar/git/2.0/bin/git",
            "/opt/homebrew/.git/config",
            "/usr/local/bin/x",
            "/Applications/Evil.app/Contents/MacOS/x",
            "/Users/u/Applications/Evil.app",
            // Model stores.
            "/Users/u/.ollama/models/manifests/registry.ollama.ai/library/m/latest",
            "/Users/u/.cache/huggingface/hub/models--a--b/snapshots/c/tokenizer_config.json",
            "/Users/u/.cache/huggingface/modules/transformers_modules/x.py",
            "/Users/u/Library/Application Support/com.joseph.froglips/model.gguf",
            "/Users/u/.llmpm/models/a/b/config.json",
            // ZDOTDIR may name any folder, so zsh's names count in all.
            "/Users/u/projects/app/.zshrc",
            "/Users/u/dots/zsh/.ZLOGIN",
            "/Users/u/x/.zcompdump-host-5.9",
            "/Users/u/x/.zsh_sessions/a.session",
            // Plug-in managers' folders, wherever zsh reads from.
            "/Users/u/.zcomet/repos/x/x.zsh",
            "/Users/u/.znap/x",
            "/Users/u/.zsh-snap/x",
            "/Users/u/.zplugin/plugins/x",
            "/Users/u/Library/Caches/antibody/x",
            "/Users/u/.fzf/bin/fzf",
            // Editor code caches and plug-in state beside protected sources.
            "/Users/u/.cache/nvim/luac/x",
            "/Users/u/.local/state/nvim/lazy/pkg-cache.lua",
            "/Users/u/Library/Application Support/Sublime Text/Installed Packages/x.sublime-package",
            "/Users/u/Library/Application Support/Sublime Text 3/Packages/User/x.py",
            "/Users/u/Library/Application Support/Sublime Merge/Packages/x.py",
            "/Users/u/Library/Jupyter/labextensions/x/package.json",
            "/Users/u/Library/Jupyter/nbextensions/x.js",
            "/Users/u/.local/share/jupyter/labextensions/x",
            "/Users/u/.jupyter/custom/custom.js",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "/opt/homebrew/var/log/x.log",
            "/opt/homebrew/var",
            "/Users/u/.cargo/registry/cache/x.crate",
            "/Users/u/.gradle/caches/x",
            "/Users/u/.m2/repository/x.jar",
            "/Users/u/.cache/pip/x",
            "/Users/u/.cache/huggingface/xet/x",
            "/Users/u/go/pkg/mod/github.com/a/b@v1/x.go",
            "/Users/u/Library/pnpm/store/v3/x",
            "/Users/u/.volta/cache/x",
            "/Users/u/miniconda3/envs/a/bin/python",
            "/Users/u/.config/zsh-notes",
            "/Users/u/projects/app/zshrc.sample",
            "/Users/u/projects/app/init.gradle.kts",
            "/Users/u/Documents/notes.txt",
        ] {
            assert!(!w(p), "{p}");
        }
        // zsh's history in either folder is unreadable to the agent too.
        assert!(rows.blocks_read(Path::new("/Users/u/.config/zsh/.zsh_history")));
    }

    #[test]
    fn zsh_startup_folders_and_moved_toolchains_are_found_from_the_startup_files() {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(home.join("dots/zsh")).unwrap();
        std::fs::write(
            home.join(".zshenv"),
            "export ZDOTDIR=\"$HOME/dots/zsh\"\nexport RUSTUP_HOME=$HOME/tools/rustup\n",
        )
        .unwrap();
        // The next folder zsh reads moves ZDOTDIR again.
        std::fs::write(
            home.join("dots/zsh/.zshenv"),
            "ZDOTDIR=${XDG_CONFIG_HOME:-$HOME/.cfg}/zsh2\nPNPM_HOME=$HOME\nGOPATH=/\n",
        )
        .unwrap();
        let env = |k: &str| (k == "CARGO_HOME").then(|| OsString::from("/srv/cargo"));
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            "dots/zsh/.zshrc",
            "dots/zsh/.zcompdump-host-5.9",
            "dots/zsh/.zsh_sessions/x.session",
            ".cfg/zsh2/.zlogin",
            "tools/rustup/toolchains/x/bin/rustc",
        ] {
            assert!(w(p), "{p}");
        }
        assert!(rows.blocks_write(Path::new("/srv/cargo/bin/x")));
        assert!(rows.blocks_read(&home.join("dots/zsh/.zsh_history")));
        // Ordinary files next to them, and a toolchain variable pointing at
        // home or the root, do not lock everything.
        for p in [
            "dots/zsh/notes.txt",
            "tools/other/x",
            "Documents/a.txt",
            "notes.txt",
        ] {
            assert!(!w(p), "{p}");
        }
        assert!(!rows.blocks_write(Path::new("/srv/cargo/registry/x")));
        assert!(!rows.blocks_write(Path::new("/srv/x")));
    }

    fn throwaway_home() -> (tempfile::TempDir, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(t.path()).unwrap();
        (t, home)
    }

    fn write(home: &Path, rel: &str, text: &str) {
        let p = home.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    /// zsh runs `F.zwc` in place of any file it sources, so every name with
    /// that ending is protected, in any letter case; nothing else is.
    #[test]
    fn compiled_zsh_files_are_protected_wherever_they_are() {
        let rows = ProtectedRows::for_home_with_env(Some(Path::new("/Users/u")), &no_env);
        let w = |p: &str| rows.blocks_write(Path::new(p));
        for p in [
            "/Users/u/.zshrc.zwc",
            "/Users/u/.zshenv.zwc",
            "/Users/u/.zprofile.zwc",
            "/Users/u/.zlogin.zwc",
            "/Users/u/.p10k.zsh.zwc",
            "/Users/u/.cargo/env.zwc",
            "/Users/u/.ZSHRC.ZWC",
            "/Users/u/.zfunc.zwc",
            "/Users/u/dotfiles/aliases.zsh.zwc",
            "/Users/u/d.zwc/inside",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "/Users/u/proj/zwc.txt",
            "/Users/u/proj/a.zwc.bak",
            "/Users/u/proj/a.zw",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    /// Every spelling of a `ZDOTDIR` assignment moves zsh's startup folder:
    /// the `:=` default, a quoted part joined to an unquoted one either way.
    #[test]
    fn every_spelling_of_a_startup_folder_assignment_is_read() {
        let text = ": ${ZDOTDIR:=$HOME/a}\n: \"${ZDOTDIR:=$HOME/b}\"\n\
                    ZDOTDIR=\"$HOME\"/c\nexport ZDOTDIR=$HOME/'d'\n\
                    ZDOTDIR=${ZDOTDIR:-${XDG_CONFIG_HOME:=$HOME/.cfg}/zsh}\n";
        let said = shell_text::read(text);
        let mut got: Vec<(&str, &str)> = said
            .assigned
            .iter()
            .filter(|(n, _)| n == "ZDOTDIR")
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        got.extend(default_assignments(text, &["ZDOTDIR", "XDG_CONFIG_HOME"]));
        let known = |n: &str| -> Vec<String> {
            (n == "HOME")
                .then(|| "/h".to_string())
                .into_iter()
                .collect()
        };
        let mut values: Vec<String> = got
            .iter()
            .flat_map(|(_, raw)| shell_text::expand(raw, &known))
            .collect();
        values.sort();
        values.dedup();
        for want in ["/h/a", "/h/b", "/h/c", "/h/d", "/h/.cfg"] {
            assert!(values.contains(&want.to_string()), "{want}: {values:?}");
        }
        for (i, dir) in ["a", "b", "c"].iter().enumerate() {
            let (_t, home) = throwaway_home();
            let line = [
                ": ${ZDOTDIR:=$HOME/a}",
                ": \"${ZDOTDIR:=$HOME/b}\"",
                "ZDOTDIR=\"$HOME\"/c",
            ][i];
            write(&home, ".zshenv", &format!("{line}\n"));
            let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
            assert!(rows.blocks_write(&home.join(dir).join(".zshrc")), "{line}");
            assert!(
                !rows.blocks_write(&home.join(dir).join("notes.txt")),
                "{line}"
            );
        }
    }

    /// Helper variables, the account name, continued lines, loops, brace
    /// expansion, sourced command output and the `${X:+...}` idiom all lead
    /// to the files and folders they name; the other files next to those
    /// stay writable.
    #[test]
    fn startup_files_are_followed_through_helpers_loops_and_continued_lines() {
        let (_t, home) = throwaway_home();
        let h = home.display().to_string();
        let user_root = home.join("users");
        write(
            &home,
            ".zshenv",
            "DOTFILES=\"$HOME/.dotfiles\"; export ZDOTDIR=\"$DOTFILES/zsh\"\n",
        );
        write(
            &home,
            ".dotfiles/zsh/.zshrc",
            &format!(
                "DOTS=$HOME/dots; source $DOTS/aliases.zsh\n\
                 for f in ~/dots/conf.d/*.zsh(N); do source $f; done\n\
                 for g (~/dots/more/*.zsh) source $g\n\
                 export \\\n  PATH=\"$HOME/cont/bin:$PATH\"\n\
                 zdot=$HOME/lower; source $zdot/x.zsh\n\
                 source <(cat ~/subst/init.zsh)\n\
                 [ -f ~/.fzf.zsh ] && source ~/.fzf.zsh\n\
                 for file in ~/.{{dotaliases,dotfuncs}}; do source \"$file\"; done\n\
                 OMZ_BASE=$HOME/fw; export ZSH=$OMZ_BASE/omz\n\
                 WASMTIME_HOME=$HOME/.wasmtime; PATH=$WASMTIME_HOME/bin:$PATH\n\
                 export ANDROID_HOME=$HOME/Android/sdk; PATH=$PATH:$ANDROID_HOME/platform-tools\n\
                 export DENO_INSTALL=\"$HOME/tools/deno\"\n\
                 export GOPATH=$HOME/ga:$HOME/gb\n\
                 export ZDOTDIR2=/x; source {}/$USER/u.zsh\n\
                 zstyle ':znap:*' repos-dir ~/zplugins\n\
                 for z in ~/deep/**/*.zsh; do source $z; done\n",
                user_root.display()
            ),
        );
        write(
            &home,
            ".fzf.zsh",
            &format!(
                "if [[ ! \"$PATH\" == *{h}/.fzf/bin* ]]; then\n  \
                 PATH=\"${{PATH:+${{PATH}}:}}{h}/fzfbin\"\nfi\n"
            ),
        );
        let env = |k: &str| (k == "USER").then(|| OsString::from("someone"));
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            ".dotfiles/zsh/.zlogin",
            ".dotfiles/zsh/.zshrc.d/x",
            "dots/aliases.zsh",
            "dots/conf.d/a.zsh",
            "dots/conf.d/new.zsh",
            "dots/more/b.zsh",
            "cont/bin/git",
            "lower/x.zsh",
            "subst/init.zsh",
            "fzfbin/fzf",
            ".dotaliases",
            ".dotfuncs",
            "fw/omz/plugins/x/x.plugin.zsh",
            ".wasmtime/bin/wasmtime",
            "Android/sdk/platform-tools/adb",
            "tools/deno/bin/x",
            "ga/bin/x",
            "gb/bin/x",
            "users/someone/u.zsh",
            "zplugins/p/p.plugin.zsh",
            "deep/a/b/c.zsh",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "dots/README.md",
            "dots/conf.d/notes.txt",
            "cont/src/x",
            "lower/other.txt",
            "Android/sdk/emulator/x",
            "ga/src/x",
            "notes.txt",
        ] {
            assert!(!w(p), "{p}");
        }
        assert!(rows.blocks_write(&home.join(".dotfiles/zsh/.zshrc")));
    }

    /// A file sourced from a tool's git checkout in home's hidden folders
    /// brings the rest of that checkout; a sourced file in a project does
    /// not lock the project.
    #[test]
    fn a_checkout_a_startup_file_sources_from_is_protected_whole() {
        let (_t, home) = throwaway_home();
        write(&home, ".plugins/zsh-x/.git/HEAD", "ref\n");
        write(
            &home,
            ".plugins/zsh-x/x.plugin.zsh",
            "source ${0:A:h}/lib/a.zsh\n",
        );
        write(&home, "work/proj/.git/HEAD", "ref\n");
        write(&home, "work/proj/env.sh", "\n");
        write(&home, ".config/.git/HEAD", "ref\n");
        write(&home, ".config/tool/init.zsh", "\n");
        write(
            &home,
            ".zshrc",
            "source ~/.plugins/zsh-x/x.plugin.zsh\nsource ~/work/proj/env.sh\n\
             source ~/.config/tool/init.zsh\n",
        );
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            ".plugins/zsh-x/lib/a.zsh",
            ".plugins/zsh-x/functions/_x",
            "work/proj/env.sh",
            ".config/tool/init.zsh",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "work/proj/src/main.rs",
            ".config/other/x.json",
            ".plugins/other",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    /// Writing through a link in a protected folder changes where it leads,
    /// so the link's target is protected too, and in a program folder the
    /// install folder it leads into; a link that stays inside is left as it
    /// is.
    #[test]
    fn the_targets_of_links_in_protected_folders_are_protected() {
        use std::os::unix::fs::symlink;
        let (_t, home) = throwaway_home();
        write(&home, ".local/share/claude/versions/1.0.0", "bin");
        write(&home, ".hx/node/bin/node", "bin");
        write(&home, "tools/t.sh", "#!/bin/sh\n");
        write(&home, "tools/other.sh", "#!/bin/sh\n");
        write(&home, "dotfiles/fish/f.fish", "\n");
        write(&home, ".config/fish/config.fish", "\n");
        std::fs::create_dir_all(home.join(".local/bin")).unwrap();
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join(".config/fish/functions")).unwrap();
        symlink(
            home.join(".local/share/claude/versions/1.0.0"),
            home.join(".local/bin/claude"),
        )
        .unwrap();
        symlink(home.join(".hx/node/bin/node"), home.join(".local/bin/node")).unwrap();
        symlink("claude", home.join(".local/bin/c")).unwrap();
        symlink(home.join("tools/t.sh"), home.join("bin/t")).unwrap();
        symlink(
            home.join("dotfiles/fish/f.fish"),
            home.join(".config/fish/functions/f.fish"),
        )
        .unwrap();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            ".local/share/claude/versions/1.0.0",
            ".local/share/claude/versions/1.0.1",
            ".hx/node/bin/node",
            ".hx/node/bin/npm",
            "tools/t.sh",
            "dotfiles/fish/f.fish",
        ] {
            assert!(w(p), "{p}");
            assert!(rows.cage_blocks_write(&home.join(p)), "{p}");
        }
        for p in [
            "tools/other.sh",
            "dotfiles/README.md",
            ".local/share/claude/notes",
            ".hx/node/lib/x",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    /// A folder on PATH, or a link target, inside the project the user chose
    /// for the agent stays writable: its builds replace it. Outside that
    /// project the same spelling is protected.
    #[test]
    fn program_folders_inside_the_chosen_project_stay_writable() {
        use std::os::unix::fs::symlink;
        let (_t, home) = throwaway_home();
        let proj = home.join("work/app");
        write(&home, "work/app/node_modules/.bin/tsc", "x");
        write(&home, "work/app/tools/run.sh", "x");
        write(&home, "work/other/bin/x", "x");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        symlink(proj.join("tools/run.sh"), home.join("bin/run")).unwrap();
        write(
            &home,
            ".zshrc",
            "export PATH=$HOME/work/app/node_modules/.bin:$HOME/work/other/bin:$PATH\n",
        );
        let inside = ProtectedRows::for_home_in_project(Some(&home), &no_env, Some(&proj));
        assert!(!inside.blocks_write(&proj.join("node_modules/.bin/tsc")));
        assert!(!inside.blocks_write(&proj.join("tools/run.sh")));
        assert!(inside.blocks_write(&home.join("work/other/bin/x")));
        let none = ProtectedRows::for_home_in_project(Some(&home), &no_env, None);
        assert!(none.blocks_write(&proj.join("node_modules/.bin/tsc")));
        assert!(none.blocks_write(&proj.join("tools/run.sh")));
    }

    /// The pager's and the search tool's start files, where they are by
    /// default and where their variables put them.
    #[test]
    fn pager_and_search_settings_are_protected() {
        let (_t, home) = throwaway_home();
        let moved = home.join("dots/keys");
        let rc = home.join("dots/rg.conf");
        let env = |k: &str| match k {
            "LESSKEYIN" => Some(moved.clone().into_os_string()),
            "RIPGREP_CONFIG_PATH" => Some(rc.clone().into_os_string()),
            _ => None,
        };
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        for p in [
            home.join(".lesskey"),
            home.join(".less"),
            home.join(".config/lesskey"),
            home.join(".ripgreprc"),
            home.join(".config/ripgrep/config"),
            moved.clone(),
            rc.clone(),
        ] {
            assert!(rows.cage_blocks_write(&p), "{p:?}");
            assert!(rows.blocks_write(&p), "{p:?}");
        }
        assert!(!rows.cage_blocks_write(&home.join("dots/other")));
    }

    /// The cage-only check counts what the sandbox profile denies, not what
    /// only the file tools refuse (credential names, `.git` folders).
    #[test]
    fn the_cage_check_counts_only_what_the_sandbox_denies() {
        let (_t, home) = throwaway_home();
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let proj = home.join("proj");
        for p in [
            proj.join(".git/node"),
            proj.join(".git/config"),
            proj.join(".env.cjs"),
            proj.join("x.p12"),
        ] {
            assert!(rows.blocks_write(&p), "{p:?}");
            assert!(!rows.cage_blocks_write(&p), "{p:?}");
        }
        // A project's policy folder is refused in the cage too.
        for p in [
            proj.join(".froglips/x"),
            proj.join("sub/.Froglips/policy.json"),
        ] {
            assert!(rows.blocks_write(&p), "{p:?}");
            assert!(rows.cage_blocks_write(&p), "{p:?}");
        }
        for p in [
            home.join(".zshrc"),
            proj.join(".zshrc"),
            proj.join("x.zwc"),
            home.join(".local/bin/x"),
            home.join("Library/LaunchAgents/a.plist"),
        ] {
            assert!(rows.cage_blocks_write(&p), "{p:?}");
        }
    }

    /// A variable set to home keeps the named rows of its group under home
    /// (`GOPATH=$HOME` puts programs in `~/bin`) but never locks home whole.
    #[test]
    fn a_base_set_to_home_keeps_its_named_subpaths() {
        let (_t, home) = throwaway_home();
        let h = home.to_string_lossy().into_owned();
        let env = |k: &str| {
            [
                "GOPATH",
                "CARGO_HOME",
                "GRADLE_USER_HOME",
                "HF_HOME",
                "LLMPM_HOME",
                "VOLTA_HOME",
                "BUN_INSTALL",
                "DENO_INSTALL_ROOT",
            ]
            .contains(&k)
            .then(|| OsString::from(&h))
        };
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            "bin/x",
            "config.toml",
            "env",
            "init.gradle.kts",
            "hub/models--a--b/x",
            "models/x",
            "install/global/x",
        ] {
            assert!(w(p), "{p}");
        }
        for p in ["notes.txt", "Documents/a.txt", "projects/app/src/main.rs"] {
            assert!(!w(p), "{p}");
        }
    }

    /// What the startup files name is protected: the folders they put on
    /// `PATH` or `fpath`, the files they source (also through a framework
    /// variable), and what those files name in turn; home, folders above it
    /// and home's own user folders are not locked whole.
    #[test]
    fn folders_and_files_the_startup_files_name_are_protected() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshrc",
            "export PATH=\"$HOME/tools/bin:$PATH\"\n\
             path=(~/zbin \"$HOME/zbin2\" $path)\n\
             fpath+=(~/.zfn)\n\
             typeset -U path\n\
             [ -f ~/dotfiles/aliases.zsh ] && source ~/dotfiles/aliases.zsh\n\
             \\. \"$HOME/google-cloud-sdk/path.zsh.inc\"\n\
             export ZSH=\"$HOME/frameworks/omz\"\n\
             source $ZSH/oh-my-zsh.sh\n\
             export PATH=$PATH:$HOME/Documents:$HOME:/\n",
        );
        write(
            &home,
            "dotfiles/aliases.zsh",
            "export PATH=$HOME/deep/bin:$PATH\n",
        );
        write(
            &home,
            ".config/fish/config.fish",
            "fish_add_path -g ~/fbin\n",
        );
        write(&home, ".bashrc", "PATH+=:~/bbin\n");
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            "tools/bin/git",
            "zbin/x",
            "zbin2/x",
            ".zfn/_f",
            "dotfiles/aliases.zsh",
            "google-cloud-sdk/path.zsh.inc",
            "frameworks/omz/oh-my-zsh.sh",
            "frameworks/omz/custom/plugins/x/x.plugin.zsh",
            "deep/bin/x",
            "fbin/x",
            "bbin/x",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "Documents/a.txt",
            "notes.txt",
            "dotfiles/README.md",
            "tools/src/x",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    /// git's included files, hook and template folders and the programs its
    /// config names are protected, also through an include; a repository
    /// the config only lists is not.
    #[test]
    fn what_git_config_includes_or_names_is_protected() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".gitconfig",
            "[include]\n\tpath = .gitconfig.work\n\
             [includeIf \"gitdir:~/w/\"]\n\tpath = ~/cfg/git-w ; for work\n\
             [core]\n\thooksPath = ~/hooks\n\tpager = ~/bin2/mypager --x\n\
             [init]\n\ttemplateDir = \"~/.tmpl\"\n\
             [alias]\n\tx = !~/scripts/x.sh arg\n\tco = checkout\n\
             [maintenance]\n\trepo = ~/proj\n",
        );
        write(&home, "cfg/git-w", "[core]\n\tfsmonitor = ~/fsm\n");
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let w = |p: &str| rows.blocks_write(&home.join(p));
        for p in [
            ".gitconfig.work",
            "cfg/git-w",
            "hooks/pre-commit",
            "bin2/mypager",
            ".tmpl/hooks/post-checkout",
            "scripts/x.sh",
            "fsm",
        ] {
            assert!(w(p), "{p}");
        }
        for p in ["proj/src/main.rs", "cfg/other", "scripts/y.sh"] {
            assert!(!w(p), "{p}");
        }
    }

    /// The paths a startup file's value names: what the shell would make of
    /// it, with a `*` for a part that cannot be worked out; none when it names
    /// no place, or could be nearly anything in a folder many share.
    #[test]
    fn startup_file_values_name_paths_or_patterns() {
        let mut v = BaseVars::empty(Some(Path::new("/Users/u")), Vec::new());
        v.users.push("u".into());
        v.add("SET", "/x");
        v.current = Some(PathBuf::from("/Users/u/.zsh/plugin/p.zsh"));
        let a = |raw: &str| -> Vec<(String, bool)> {
            v.places(raw)
                .iter()
                .map(|(p, unknown)| (p.to_string_lossy().into_owned(), *unknown))
                .collect()
        };
        for (raw, path) in [
            ("$HOME/.config/zsh", "/Users/u/.config/zsh"),
            (
                "${XDG_CONFIG_HOME:-$HOME/.config}/zsh",
                "/Users/u/.config/zsh",
            ),
            ("${ZDOTDIR:-~}/.zshrc", "/Users/u/.zshrc"),
            ("${${(%):-%x}:A:h}/lib.zsh", "/Users/u/.zsh/plugin/lib.zsh"),
            ("$(dirname \"$0\")/../a.zsh", "/Users/u/.zsh/a.zsh"),
            ("~/$(uname)/a.zsh", "/Users/u/Darwin/a.zsh"),
        ] {
            assert_eq!(a(raw), [(path.to_string(), false)], "{raw}");
        }
        for (raw, path) in [
            ("$HOME/dots/$THEME.zsh", "/Users/u/dots/*.zsh"),
            ("$HOME/dots/$THEME/init.zsh", "/Users/u/dots/*/init.zsh"),
            ("$HOME/dots-$THEME/init.zsh", "/Users/u/dots-*/init.zsh"),
        ] {
            assert_eq!(a(raw), [(path.to_string(), true)], "{raw}");
        }
        for none in [
            "$UNKNOWN/z",
            "${UNKNOWN}",
            "`pwd`",
            "$(some-tool --where)/z",
            "\"open",
            "relative/x",
            "~/dots/$1",
            // Anything in home, or in a folder many tools share.
            "$HOME/$X",
            "$HOME/$X/init.zsh",
            "$HOME/.$X",
            "$HOME/.config/$X",
            "$HOME/Documents/$X/a.zsh",
            "/tmp/$X/init.sh",
            "/private/var/folders/$X/y",
        ] {
            assert!(a(none).is_empty(), "{none}: {:?}", a(none));
        }
    }

    /// Folders a `path` or `fpath` array names over several lines, with
    /// zsh's glob qualifiers or by index, are protected like those of a
    /// one-line array. The folders beside them are not.
    #[test]
    fn folder_arrays_over_several_lines_and_with_qualifiers_are_read() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshrc",
            "path=(\n  $HOME/tools/bin(N-/)\n  \"$HOME/my tools/bin\"  # mine\n  $path\n)\n\
             fpath=(\n  ~/zfunc(N)\n  $fpath\n)\n\
             typeset -U path[1,0]=(~/first/bin)\n\
             module_path+=( ~/zmods )\n\
             path_prepend() { PATH=\"$1:$PATH\" }\npath_prepend ~/helped/bin\n",
        );
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        for d in [
            "tools/bin",
            "my tools/bin",
            "zfunc",
            "first/bin",
            "zmods",
            "helped/bin",
        ] {
            assert!(rows.blocks_write(&home.join(d).join("git")), "{d}");
        }
        for free in ["tools/notes.txt", "other/bin/git", "first/notes.txt"] {
            assert!(!rows.blocks_write(&home.join(free)), "{free}");
        }
    }

    /// Sourced files are found where a link leads (`:A`), through nested
    /// expansions, `~` as a default, arrays and bash's own names for the
    /// file being read.
    #[test]
    fn sourced_files_are_found_through_links_and_defaults() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            "dotfiles/zsh/zshrc",
            "source ${0:A:h}/aliases.zsh\n\
             source ${${(%):-%x}:A:h}/funcs.zsh\n\
             source \"$(dirname \"$(readlink -f \"$0\")\")/keys.zsh\"\n\
             source ${ZDOTDIR:-~}/local.zsh\n\
             source ~/work/$HOST.zsh\n\
             source ~/plugins/$(uname -s)/init.zsh\n\
             files=(~/conf/a.zsh\n  ~/conf/b.zsh)\n\
             for f in \"${files[@]}\"; do source $f; done\n\
             fpath=(${ZDOTDIR:-~}/functions $fpath)\n",
        );
        std::os::unix::fs::symlink(home.join("dotfiles/zsh/zshrc"), home.join(".zshrc")).unwrap();
        write(
            &home,
            ".bashrc",
            "source \"${BASH_SOURCE%/*}/bash/extra.sh\"\n\
             . \"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")\" && pwd)/bash/more.sh\"\n",
        );
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        let host = format!("work/{}.zsh", host_name().unwrap());
        for f in [
            "dotfiles/zsh/aliases.zsh",
            "dotfiles/zsh/funcs.zsh",
            "dotfiles/zsh/keys.zsh",
            "local.zsh",
            &host,
            "plugins/Darwin/init.zsh",
            "conf/a.zsh",
            "conf/b.zsh",
            "functions/_x",
            "bash/extra.sh",
            "bash/more.sh",
        ] {
            assert!(rows.blocks_write(&home.join(f)), "{f}");
        }
        for free in [
            "dotfiles/zsh/notes.txt",
            "work/other.zsh",
            "plugins/Linux/init.zsh",
            "conf/c.zsh",
            "bash/readme",
            "projects/app/main.c",
        ] {
            assert!(!rows.blocks_write(&home.join(free)), "{free}");
        }
    }

    /// Where part of a name cannot be worked out, the files and folders there
    /// are that it could name are protected, and nothing beside them; in the
    /// project the person chose they stay free.
    #[test]
    fn a_partly_unknown_name_protects_only_what_it_could_name_now() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshrc",
            "source ~/plugs/$NAME/init.zsh\nsource ~/dots/$THEME.zsh\n\
             source ~/snips/$SNIP\nexport PATH=~/sdk/$SDK/bin:~/work/$APP:$PATH\n\
             source ~/$ANY/env.sh\n",
        );
        for f in [
            "plugs/a/init.zsh",
            "plugs/a/README.md",
            "dots/dark.zsh",
            "dots/notes.txt",
            "snips/one.zsh",
            "snips/notes.txt",
            "sdk/v1/bin/tool",
            "work/app/main.c",
            "work/env.sh",
        ] {
            write(&home, f, "# x\n");
        }
        let rows = ProtectedRows::for_home_in_project(Some(&home), &no_env, None);
        for f in [
            "plugs/a/init.zsh",
            "dots/dark.zsh",
            "snips/one.zsh",
            "sdk/v1/bin/other",
        ] {
            assert!(rows.blocks_write(&home.join(f)), "{f}");
        }
        for free in [
            "plugs/a/README.md",
            "plugs/new/init.zsh",
            "dots/notes.txt",
            "snips/notes.txt",
            "sdk/v1/notes",
            "work/app/main.c",
            "work/env.sh",
        ] {
            assert!(!rows.blocks_write(&home.join(free)), "{free}");
        }
        let dots = home.join("dots");
        let rows = ProtectedRows::for_home_in_project(Some(&home), &no_env, Some(&dots));
        assert!(!rows.blocks_write(&dots.join("dark.zsh")));
    }

    /// Lines many people have in their startup files do not take their
    /// projects from them: an alias that enters an environment or a project,
    /// a module path or a compiler in a project, a pattern over a folder that
    /// holds the chosen project, a temporary folder on `PATH`.
    #[test]
    fn ordinary_startup_lines_leave_projects_and_temporary_folders_free() {
        let (_t, home) = throwaway_home();
        write(&home, "work/app/.git/HEAD", "ref\n");
        write(&home, "work/app/env.zsh", "\n");
        write(&home, "work/app/src/lib.py", "\n");
        write(&home, "work/app/node_modules/.bin/x", "\n");
        write(&home, "pylib/x.py", "\n");
        std::fs::write(home.join("work/app/edit"), b"\xcf\xfa\xed\xfe\x0c").unwrap();
        let lines = "alias va='source ~/work/app/.venv/bin/activate'\n\
             work() { cd ~/work/app; source ~/work/app/venv/bin/activate; ~/work/app/run.sh }\n\
             alias dev='~/work/app/run.sh'\nalias envs='. ~/work/app/dev-env.sh'\n\
             export PYTHONPATH=~/work/app/src:~/pylib:~/.pylib\nexport CC=~/work/app/build/cc\n\
             export PATH=$HOME/work/$APP/node_modules/.bin:$PATH\n\
             export GIT_CONFIG_GLOBAL=/dev/null PIP_CONFIG_FILE=/dev/null\n\
             export GIT_SSH_COMMAND='ssh -o UserKnownHostsFile=/dev/null'\n\
             eval \"$(~/work/app/target/debug/tool init zsh)\"\n\
             export EDITOR=~/work/app/edit VISUAL=~/work/app/edit.sh\n\
             source /dev/stdin <<< x\nexport FZF_DEFAULT_COMMAND='cat ~/work/app/list.txt'\n\
             open ~/work/app/notes.txt\n";
        // With these the folder above the project is on `PATH` and read whole.
        let above = "export PATH=/tmp:/private/var/folders/aa/bb/T:~/work:$PATH\n\
             for f in ~/work/**/*.zsh; do source $f; done\n";
        write(&home, ".zshrc", &format!("{lines}{above}"));
        let proj = home.join("work/app");
        let rows = ProtectedRows::for_home_in_project(Some(&home), &no_env, Some(&proj));
        for free in [
            ".venv/bin/activate",
            "venv/bin/activate",
            "run.sh",
            "dev-env.sh",
            "src/lib.py",
            "build/cc",
            "main.c",
            "notes.txt",
            "list.txt",
            "node_modules/.bin/x",
            "target/debug/tool",
            "edit",
        ] {
            assert!(!rows.blocks_write(&proj.join(free)), "{free}");
        }
        for free in [
            "/dev/null",
            "/dev/stdin",
            "/tmp/x",
            "/private/tmp/x",
            "/private/var/folders/aa/bb/T/x",
        ] {
            assert!(!rows.blocks_write(Path::new(free)), "{free}");
        }
        assert!(!rows.blocks_write(&home.join("pylib/x.py")));
        // What does run when a shell starts, or is an installed tool's, is not.
        assert!(rows.blocks_write(&proj.join("env.zsh")));
        assert!(rows.blocks_write(&proj.join("edit.sh")));
        assert!(rows.blocks_write(&home.join(".pylib/x.py")));
        write(&home, ".zshrc", lines);
        let none = ProtectedRows::for_home_in_project(Some(&home), &no_env, None);
        assert!(!none.blocks_write(&proj.join(".venv/bin/activate")));
        assert!(!none.blocks_write(&proj.join("run.sh")));
        assert!(!none.blocks_write(&proj.join("src/lib.py")));
        assert!(!none.blocks_write(&proj.join("build/cc")));
        assert!(!none.blocks_write(&proj.join("node_modules/.bin/x")));
    }

    /// `source` and `.` are found behind prefix words and options and
    /// inside command strings, and a program a startup file runs is found.
    #[test]
    fn sourcing_behind_prefix_words_and_in_command_strings_is_followed() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshrc",
            "zsh-defer source ~/d/a.zsh\nzsh-defer -c 'source ~/d/b.zsh'\n\
             emulate sh -c '. ~/d/c.sh'\nsource -- ~/d/e.zsh\n\
             if source ~/d/f.zsh; then :; fi\n! source ~/d/g.zsh\n\
             noglob source ~/d/h.zsh\ntime source ~/d/i.zsh\n\
             while source ~/d/j.zsh; do break; done\n~/d/run.sh &\npython3 ~/d/x.py\n",
        );
        // A file found this way is read in turn.
        write(&home, "d/a.zsh", "builtin source ~/d2/next.zsh\n");
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        for f in [
            "a.zsh", "b.zsh", "c.sh", "e.zsh", "f.zsh", "g.zsh", "h.zsh", "i.zsh", "j.zsh",
            "run.sh", "x.py",
        ] {
            assert!(rows.blocks_write(&home.join("d").join(f)), "{f}");
        }
        assert!(rows.blocks_write(&home.join("d2/next.zsh")));
        assert!(!rows.blocks_write(&home.join("d/notes.txt")));
    }

    /// The files and programs that variables name are protected, whether a
    /// startup file or the app's own environment sets them: start files,
    /// git's config file and what it names, the command lines of editors,
    /// pagers and `less`'s filter, and code named in interpreter options.
    #[test]
    fn files_and_programs_that_variables_name_are_protected() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshenv",
            "export BASH_ENV=~/sh/env.sh ENV=$HOME/sh/shrc\n\
             export PYTHONSTARTUP=\"$HOME/py/start.py\"\n\
             export INPUTRC=~/rl/inputrc\n\
             export GIT_CONFIG_GLOBAL=~/gitcfg/config\n\
             export EDITOR=\"vim -u ~/ed/vimrc\" VISUAL=\"$HOME/ed/visual --wait\"\n\
             export PAGER='~/pg/pager -R'\n\
             export LESSOPEN=\"|$HOME/pg/lessfilter %s\"\n\
             export GIT_SSH_COMMAND=\"ssh -o ProxyCommand=$HOME/net/proxy\"\n\
             export NODE_OPTIONS=\"--require $HOME/js/hook.js --env-file=$HOME/js/vars.txt\"\n",
        );
        write(
            &home,
            "gitcfg/config",
            "[core]\n\tpager = ~/gitcfg/pager.sh\n",
        );
        // A start file the shells read is read like any other.
        write(&home, "sh/env.sh", ". ~/sh/more.sh\n");
        let app = home.join("app-env");
        let env = |k: &str| -> Option<OsString> {
            match k {
                "GIT_EDITOR" => Some(app.join("editor").into_os_string()),
                "WGETRC" => Some(app.join("wgetrc").into_os_string()),
                "MANPAGER" => Some(format!("{} -s", app.join("manpager").display()).into()),
                _ => None,
            }
        };
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        for f in [
            "sh/env.sh",
            "sh/shrc",
            "sh/more.sh",
            "py/start.py",
            "rl/inputrc",
            "gitcfg/config",
            "gitcfg/pager.sh",
            "ed/vimrc",
            "ed/visual",
            "pg/lessfilter",
            "net/proxy",
            "js/hook.js",
            "app-env/editor",
            "app-env/wgetrc",
            "app-env/manpager",
        ] {
            assert!(rows.blocks_write(&home.join(f)), "{f}");
        }
        for free in [
            "sh/notes.txt",
            "ed/readme",
            "pg/other",
            "js/app.js",
            "js/vars.txt",
            "py/app.py",
            "app-env/notes",
        ] {
            assert!(!rows.blocks_write(&home.join(free)), "{free}");
        }
    }

    /// Every program a git command line runs is protected, not only its
    /// first word, under every key git runs a command from; a document it
    /// only opens is not.
    #[test]
    fn every_program_a_git_command_line_runs_is_protected() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".gitconfig",
            "[alias]\n\tone = !sh ~/g/one.sh\n\ttwo = \"!f() { ~/g/two.sh \\\"$@\\\"; }; f\"\n\
             \tthree = !GIT_PAGER=~/g/three git log\n\tfour = \"!true && \\\n   ~/g/four\"\n\
             \tfive = !env python3 ~/g/five.py\n\tsix = !xargs ~/g/six\n\
             \ttodo = !less ~/g/todo.md\n\
             [core]\n\tsshCommand = ssh -o ProxyCommand=~/g/proxy\n\
             [sendemail]\n\tsendmailCmd = ~/g/sendmail -t\n\ttoCmd = ~/g/to\n\tccCmd = ~/g/cc\n\
             [remote \"origin\"]\n\tuploadpack = ~/g/upload-pack\n\treceivepack = ~/g/receive-pack\n\
             [gpg \"ssh\"]\n\tprogram = ~/g/ssh-sign\n\tdefaultKeyCommand = ~/g/key\n\
             [submodule \"x\"]\n\tupdate = !~/g/update.sh\n\
             [user]\n\tname = ~/g/not-a-command\n",
        );
        write(&home, "g/six", "#!/bin/sh\n");
        write(&home, "g/todo.md", "- a\n");
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        for f in [
            "one.sh",
            "two.sh",
            "three",
            "four",
            "five.py",
            "six",
            "proxy",
            "sendmail",
            "to",
            "cc",
            "upload-pack",
            "receive-pack",
            "ssh-sign",
            "key",
            "update.sh",
        ] {
            assert!(rows.blocks_write(&home.join("g").join(f)), "{f}");
        }
        for free in ["not-a-command", "todo.md", "notes.txt"] {
            assert!(!rows.blocks_write(&home.join("g").join(free)), "{free}");
        }
    }

    /// Files sourced through a pattern that names folders (`*/` or `**/`) are
    /// read too, so what they source and put on `PATH` is protected. A folder
    /// with more entries than are looked at is noted.
    #[test]
    fn files_sourced_through_folder_patterns_are_read() {
        let (_t, home) = throwaway_home();
        write(
            &home,
            ".zshrc",
            "for f in ~/dots/**/*.zsh; do source $f; done\nsource ~/mods/*/path.zsh\n",
        );
        write(&home, "dots/a/b/deep.zsh", "source ~/far/away.zsh\n");
        write(&home, "dots/top.zsh", "source ~/far/top.zsh\n");
        write(&home, "mods/x/path.zsh", "path+=(~/modbin)\n");
        let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
        for f in [
            "far/away.zsh",
            "far/top.zsh",
            "modbin/tool",
            "mods/x/path.zsh",
            "mods/new/path.zsh",
            "dots/a/b/deep.zsh",
            "dots/new/x.zsh",
        ] {
            assert!(rows.blocks_write(&home.join(f)), "{f}");
        }
        for free in ["far/notes.txt", "mods/x/readme", "mods/notes.txt"] {
            assert!(!rows.blocks_write(&home.join(free)), "{free}");
        }
        let groups = &manifest().runs_later.groups;
        assert!(!BaseVars::read(Some(&home), groups, &no_env).cut_short);
        for i in 0..300 {
            write(&home, &format!("mods/m{i:03}/path.zsh"), "# none\n");
        }
        assert!(BaseVars::read(Some(&home), groups, &no_env).cut_short);
    }

    /// The kept rows are those of the project chosen now: a folder a startup
    /// file puts on `PATH` is free again as soon as its project is chosen.
    #[test]
    fn choosing_another_project_makes_new_rows_at_once() {
        let _g = crate::agent::workspace::WS_TEST_LOCK.lock();
        let before = crate::agent::get_workspace_root();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let choose = |d: &Path| {
            let real = std::fs::canonicalize(d).unwrap();
            crate::agent::change_workspace_root(Some(&real.to_string_lossy())).unwrap();
        };
        choose(a.path());
        let first = protected_rows();
        choose(b.path());
        assert!(!Arc::ptr_eq(&first, &protected_rows()));
        crate::agent::change_workspace_root(before.as_deref()).unwrap();
    }

    /// A startup file is read again when it changed, also to the same length.
    #[test]
    fn a_changed_startup_file_is_read_again() {
        let (_t, home) = throwaway_home();
        for (text, dir, other) in [
            ("path+=(~/aaa)\n", "aaa", "bbb"),
            ("path+=(~/bbb)\n", "bbb", "aaa"),
        ] {
            write(&home, ".zshrc", text);
            let rows = ProtectedRows::for_home_with_env(Some(&home), &no_env);
            assert!(rows.blocks_write(&home.join(dir).join("x")), "{dir}");
            assert!(!rows.blocks_write(&home.join(other).join("x")), "{other}");
        }
    }

    /// The rows for a home with a framework, its plug-ins, a prompt theme and
    /// a version manager are built in the time a command can wait for.
    #[test]
    fn rows_for_a_large_shell_setup_are_built_quickly() {
        let (_t, home) = throwaway_home();
        let mut plugins = String::new();
        for i in 0..20 {
            plugins.push_str(&format!("  plug{i}\n"));
            let mut body = String::from("0=${(%):-%N}\nfpath+=(${0:A:h}/functions)\n");
            for j in 0..150 {
                body.push_str(&format!(
                    "function plug{i}_{j}() {{\n  local dir=\"${{PLUG{j}:-$HOME/.cache}}/x\" it='a b'\n  \
                     [[ -n $dir && -r \"$dir/f\" ]] || return 1  # it's fine\n  \
                     echo \"$(cd \"$dir\" && pwd)\" | grep -q 'x y'\n}}\nalias p{i}_{j}='git log --oneline'\n"
                ));
            }
            write(
                &home,
                &format!(".oh-my-zsh/plugins/plug{i}/plug{i}.plugin.zsh"),
                &body,
            );
        }
        for i in 0..24 {
            let body = "setopt x\nbindkey '^x' y\nexport A=\"${A:-b}\"\n".repeat(100);
            write(&home, &format!(".oh-my-zsh/lib/l{i}.zsh"), &body);
        }
        write(
            &home,
            ".oh-my-zsh/oh-my-zsh.sh",
            "[[ -n \"$ZSH\" ]] || export ZSH=\"${${(%):-%x}:a:h}\"\n\
             fpath=(\"$ZSH/functions\" \"$ZSH/completions\" $fpath)\n\
             for config_file (\"$ZSH\"/lib/*.zsh); do source $config_file; done\n\
             for plugin ($plugins); do source \"$ZSH/plugins/$plugin/$plugin.plugin.zsh\"; done\n",
        );
        let theme: String = (0..1700)
            .map(|i| {
                format!("  typeset -g POWERLEVEL9K_X{i}='%F{{$c}} \u{e0b0} ${{P9K_CONTENT}}'\n")
            })
            .collect();
        write(&home, ".p10k.zsh", &format!("() {{\n{theme}}}\n"));
        let nvm: String = (0..900)
            .map(|i| format!("nvm_{i}() {{\n  local V\n  V=\"$(nvm_x \"${{1-}}\" | command sed 's/a/b/')\"\n  if [ -n \"$V\" ]; then echo \"$V\"; fi\n}}\n"))
            .collect();
        write(&home, ".nvm/nvm.sh", &nvm);
        write(
            &home,
            ".zshrc",
            &format!(
                "export ZSH=\"$HOME/.oh-my-zsh\"\nplugins=(\n{plugins})\nsource $ZSH/oh-my-zsh.sh\n\
                 export NVM_DIR=\"$HOME/.nvm\"\n[ -s \"$NVM_DIR/nvm.sh\" ] && \\. \"$NVM_DIR/nvm.sh\"\n\
                 [[ ! -f ~/.p10k.zsh ]] || source ~/.p10k.zsh\n"
            ),
        );
        let times: Vec<Duration> = (0..5)
            .map(|_| {
                let t = Instant::now();
                let rows = ProtectedRows::for_home_in_project(Some(&home), &no_env, None);
                assert!(rows.blocks_write(&home.join(".oh-my-zsh/plugins/plug3/x")));
                t.elapsed()
            })
            .collect();
        eprintln!("rows built in {times:?}");
        // Unoptimized test builds are many times slower than the app, and the
        // first time also reads the files.
        let best = times[1..].iter().min().unwrap();
        assert!(*best < Duration::from_millis(1000), "{times:?}");
    }

    /// A tool that honours an XDG variable reads its protected files from
    /// that folder too.
    #[test]
    fn rows_under_the_xdg_folders_follow_their_variables() {
        let (_t, home) = throwaway_home();
        let x = home.join("xdg");
        let env = |k: &str| match k {
            "XDG_CONFIG_HOME" => Some(x.join("config").into_os_string()),
            "XDG_DATA_HOME" => Some(x.join("data").into_os_string()),
            _ => None,
        };
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        for p in [
            "config/git/config",
            "config/nvim/init.lua",
            "config/vim/vimrc",
            "config/zsh/.zshrc",
            "data/nvim/site/plugin/x.lua",
            "data/gh/extensions/x",
        ] {
            assert!(rows.blocks_write(&x.join(p)), "{p}");
        }
        assert!(!rows.blocks_write(&x.join("config/someapp/x.json")));
        assert!(!rows.blocks_write(&x.join("data/notes.txt")));
    }

    /// An XDG folder moved to a folder in home that is not hidden is part of
    /// home's settings area, whether the app's environment or a startup file
    /// moves it; one that stays hidden, or leaves home, adds nothing.
    #[test]
    fn moved_xdg_folders_join_the_settings_area() {
        let (_t, home) = throwaway_home();
        std::fs::write(
            home.join(".zshrc"),
            "export XDG_CONFIG_HOME=$HOME/cfg\nexport XDG_DATA_HOME=$HOME/.data2\n",
        )
        .unwrap();
        let state = home.join("state");
        let env = |k: &str| match k {
            "XDG_STATE_HOME" => Some(state.clone().into_os_string()),
            "XDG_CACHE_HOME" => Some(OsString::from("/elsewhere/cache")),
            _ => None,
        };
        let rows = ProtectedRows::for_home_with_env(Some(&home), &env);
        assert!(rows.settings_areas.contains(&home.join("cfg")), "{rows:?}");
        assert!(rows.settings_areas.contains(&state), "{rows:?}");
        assert_eq!(rows.settings_areas.len(), 2, "{:?}", rows.settings_areas);
        // Nor can commands be allowed to write there.
        let why = cage_write_refusal(&home.join("cfg"), Some(&home), &rows, false);
        assert!(why.is_some_and(|w| w.contains("settings")));
    }

    /// The twins of protected rows: the other spellings and folders the same
    /// tools read, the program folders shells put on `PATH`, and the
    /// toolchains other version managers and wrappers run.
    #[test]
    fn the_twins_of_protected_rows_are_protected_too() {
        let rows = ProtectedRows::for_home_with_env(Some(Path::new("/Users/u")), &no_env);
        let w = |p: &str| rows.blocks_write(&Path::new("/Users/u").join(p));
        for p in [
            ".config/vim/vimrc",
            ".homebrew/brew.env",
            ".config/homebrew/brew.env",
            "Library/Jupyter/kernels/py/kernel.json",
            ".jupyter/jupyter_server_config.json",
            ".ipython/profile_work/startup/x.py",
            ".gitconfig.local",
            ".githooks/pre-commit",
            ".git-templates/hooks/x",
            ".npm-init.js",
            ".local/share/gh/extensions/gh-x/gh-x",
            "Library/Application Scripts/com.x/run.scpt",
            ".vscode-oss/extensions/x/package.json",
            ".windsurf/extensions/x/package.json",
            "Library/Application Support/Windsurf/User/settings.json",
            "Library/Application Support/Google/AndroidStudio2024.1/plugins/x.jar",
            ".virtualenvs/postactivate",
            ".zfunc/_x",
            ".zsh_aliases",
            ".bash_completion.d/x",
            ".rvm/scripts/rvm",
            ".rvmrc",
            ".rubies/ruby-3.3.0/bin/ruby",
            ".rye/shims/python",
            ".dotnet/dotnet",
            ".dotnet/sdk/8.0.100/x.dll",
            ".pub-cache/bin/x",
            "flutter/bin/flutter",
            "flutter/bin/cache/dart-sdk/bin/dart",
            "google-cloud-sdk/path.zsh.inc",
            "Library/Developer/Toolchains/swift.xctoolchain/x",
            "Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home/bin/java",
            "sdk/go1.22.0/bin/go",
            ".cache/node/corepack/pnpm/9.0.0/bin/pnpm.cjs",
            ".sdkman/var/candidates",
            "bin/git",
            ".npm-global/bin/x",
            ".npm-global/lib/node_modules/x/index.js",
            ".gem/ruby/3.3.0/bin/x",
            "Library/Python/3.12/bin/x",
            ".docker/bin/docker",
            ".nix-profile/bin/x",
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            ".dotnet/TelemetryStorageService/x",
            "flutter/bin/cache/artifacts/engine/x",
            ".rvm/log/x",
            ".gem/ruby/3.3.0/gems/x/lib/x.rb",
            ".cache/node/other",
            ".sdkman/tmp/x",
            ".virtualenvs/env/lib/x.py",
            "projects/app/bin/run.sh",
        ] {
            assert!(!w(p), "{p}");
        }
    }

    /// The check for a new `.env` file waives the file-name rule and no other.
    #[test]
    fn a_new_env_file_is_blocked_by_every_rule_but_its_name() {
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home(Some(home));
        let at = |p: &str| rows.blocks_new_env_file(&home.join(p));
        for p in ["app/.env", "Documents/site/.env.local"] {
            assert!(!at(p), "{p}");
            assert!(rows.blocks_write(&home.join(p)), "{p}");
            assert!(rows.blocks_read(&home.join(p)), "{p}");
        }
        for p in [
            ".ssh/.env",
            ".aws/.env",
            "Library/LaunchAgents/.env",
            "app/.git/.env",
        ] {
            assert!(at(p), "{p}");
        }
    }

    /// The renderer asks for the `anyDepth` names in any folder; each one is
    /// an inventory entry in home, which the gates protect.
    #[test]
    fn any_depth_names_are_inventory_entries_in_home() {
        let rows = ProtectedRows::for_home_with_env(Some(Path::new("/Users/u")), &no_env);
        for n in &manifest().runs_later.any_depth {
            assert!(rows.blocks_write(&Path::new("/Users/u").join(n)), "{n}");
        }
    }

    #[test]
    fn launchers_name_the_toolchains_they_dispatch_to() {
        let home = Path::new("/Users/u");
        assert!(dispatched_folders("rustup", Some(home)).contains(&home.join(".rustup")));
        assert!(dispatched_folders("RUSTUP", Some(home)).contains(&home.join(".rustup")));
        assert!(dispatched_folders("cargo", Some(home)).is_empty());
        assert!(dispatched_folders("node", Some(home)).is_empty());
        assert!(is_base_variable("RUSTUP_HOME"));
        assert!(is_base_variable("CARGO_HOME"));
        assert!(is_base_variable("HOME"));
        assert!(is_base_variable("XDG_CONFIG_HOME"));
        assert!(!is_base_variable("API_TOKEN"));
    }

    #[test]
    fn rows_another_row_covers_are_left_out_but_stay_blocked() {
        let home = Path::new("/Users/u");
        let rows = ProtectedRows::for_home_with_env(Some(home), &|_| None);
        for r in &rows.write {
            assert!(
                !r.ancestors()
                    .skip(1)
                    .any(|a| rows.write.contains(&a.to_path_buf())),
                "{} lies inside another row",
                r.display()
            );
            assert!(
                !rows.startup_code.iter().any(|g| g.covers(r)),
                "{} is inside a pattern",
                r.display()
            );
        }
        assert!(!rows.write.contains(&home.join(".rustup/toolchains")));
        assert!(rows.blocks_write(&home.join(".rustup/toolchains/x/bin/cargo")));
        assert!(!rows
            .write
            .iter()
            .any(|r| r.starts_with("/opt/homebrew/bin")));
        assert!(rows.blocks_write(Path::new("/opt/homebrew/bin/hf")));
        assert!(!rows.blocks_write(Path::new("/opt/homebrew/var/db/x")));
    }

    #[test]
    fn write_is_superset_of_read_for_every_entry() {
        // The path gates rely on this invariant (write gate calls read gate
        // first), so the manifest must never have read=true without write=true.
        let m = manifest();
        for e in m
            .protected_paths
            .absolute
            .iter()
            .chain(m.protected_paths.home_relative.iter())
        {
            if e.read {
                assert!(e.write, "read=true requires write=true for {}", e.path);
            }
        }
    }
}
