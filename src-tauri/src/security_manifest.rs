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
    fn new(base: &Path, rel: &str, names: &[String]) -> Self {
        let mut raw = raw_components(base);
        raw.extend(raw_components(Path::new(rel)));
        StartupCodeFolder {
            folder: raw.iter().map(|c| fold_name(c)).collect(),
            raw,
            names: names.iter().map(|n| fold_name(n)).collect(),
            raw_names: names.to_vec(),
        }
    }

    /// True when `p` is a matching entry in the folder, or inside one.
    pub fn covers(&self, p: &Path) -> bool {
        let comps = folded_components(p);
        comps.len() > self.folder.len()
            && self.folder.iter().zip(&comps).all(|(g, c)| glob_name(g, c))
            && self
                .names
                .iter()
                .any(|g| glob_name(g, &comps[self.folder.len()]))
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
}

fn rows_and_real_locations<'a>(
    absolute: impl Iterator<Item = &'a str>,
    home_relative: impl Iterator<Item = &'a str>,
    home: Option<&Path>,
    links: &mut Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = absolute.map(PathBuf::from).collect();
    if let Some(home) = home {
        out.extend(home_relative.map(|r| home.join(r)));
    }
    for i in 0..out.len() {
        let (real, passed) = link_chain(&out[i]);
        if !out.contains(&real) {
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

impl ProtectedRows {
    pub fn for_home(home: Option<&Path>) -> Self {
        let m = manifest();
        let mut links = Vec::new();
        let read = rows_and_real_locations(m.absolute_read(), m.home_read(), home, &mut links);
        // Folders the programs the app runs outside the sandbox load code from.
        let runtime: Vec<String> = crate::programs::runtime_folders(home)
            .into_iter()
            .filter_map(|p| p.to_str().map(str::to_string))
            .collect();
        let write = rows_and_real_locations(
            m.absolute_write().chain(runtime.iter().map(String::as_str)),
            m.home_write(),
            home,
            &mut links,
        );
        let sandbox_deny = rows_and_real_locations(
            m.absolute_sandbox_deny(),
            m.home_sandbox_deny(),
            home,
            &mut links,
        );
        let mut startup_code = Vec::new();
        if let Some(home) = home {
            for f in &m.startup_code_folders.folders {
                let pat = StartupCodeFolder::new(home, &f.path, &f.names);
                for dir in pat.existing() {
                    let (real, passed) = link_chain(&dir);
                    if real != dir {
                        startup_code.push(StartupCodeFolder::new(&real, "", &f.names));
                        for l in passed {
                            if !links.contains(&l) {
                                links.push(l);
                            }
                        }
                    }
                }
                startup_code.push(pat);
            }
        }
        ProtectedRows {
            read,
            write,
            sandbox_deny,
            links,
            startup_code,
        }
    }

    /// Read gate: a protected row or a credential file name.
    pub fn blocks_read(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.read.iter().any(|r| path_under(p, r)) || manifest().is_credential_basename(p)
    }

    /// Write gate: everything the read gate blocks, `.git` folders, every
    /// write row, the links on the way to a row and startup-code entries.
    pub fn blocks_write(&self, p: &Path) -> bool {
        let p = &without_data_volume_prefix(p);
        self.blocks_read(p)
            || manifest().in_write_protected_dir(p)
            || self.write.iter().any(|r| path_under(p, r))
            || self
                .links
                .iter()
                .any(|l| path_under(p, l) && path_under(l, p))
            || self.startup_code.iter().any(|f| f.covers(p))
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

/// How long [`protected_rows`] reuses its answer before looking at the disk
/// again for links the user added.
const ROWS_REFRESH: Duration = Duration::from_secs(2);

type CachedRows = (Instant, Option<PathBuf>, Arc<ProtectedRows>);
static ROWS: parking_lot::Mutex<Option<CachedRows>> = parking_lot::Mutex::new(None);

/// [`ProtectedRows`] for the current home folder.
pub fn protected_rows() -> Arc<ProtectedRows> {
    let home = dirs::home_dir();
    let mut cached = ROWS.lock();
    if let Some((at, h, rows)) = cached.as_ref() {
        if at.elapsed() < ROWS_REFRESH && *h == home {
            return rows.clone();
        }
    }
    let rows = Arc::new(ProtectedRows::for_home(home.as_deref()));
    *cached = Some((Instant::now(), home, rows.clone()));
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

/// Home-relative folders whose matching entries run as code on start.
#[derive(Debug, Clone, Deserialize)]
pub struct StartupCodeFolders {
    pub folders: Vec<StartupCodeFolderRow>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartupCodeFolderRow {
    /// Relative to `$HOME`; `*` matches within one name.
    pub path: String,
    /// Entry names (with `*`) that are protected, with everything inside.
    pub names: Vec<String>,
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
    #[serde(rename = "startupCodeFolders")]
    pub startup_code_folders: StartupCodeFolders,
    #[serde(rename = "secretPatterns")]
    pub secret_patterns: SecretPatterns,
}

/// Raw manifest text, baked into the binary at compile time.
const MANIFEST_JSON: &str = include_str!("../security-manifest.json");

static MANIFEST: OnceLock<SecurityManifest> = OnceLock::new();

/// The parsed manifest. Parse failure is a developer error (the JSON is a
/// checked-in literal validated by tests), so we panic-fast at first use rather
/// than silently degrading the security gates to "allow everything".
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

    #[test]
    fn python_startup_files_are_protected_and_packages_are_not() {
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
        ] {
            assert!(w(p), "{p}");
        }
        for p in [
            "/Users/u/Library/Python/3.9/lib/python/site-packages/requests/__init__.py",
            "/Users/u/Library/Python/3.9/lib/python/site-packages/requests-2.0.dist-info/RECORD",
            "/Users/u/Library/Python/3.9/bin/flask",
            "/Users/u/.local/lib/python3.12/site-packages/a/b.pth",
            "/Users/u/.jupyter/lab/user-settings/x.json",
            "/Users/u/project/site-packages/x.pth",
        ] {
            assert!(!w(p), "{p}");
        }
        let lvl = |p: &str| rows.holds_startup_code(Path::new(p));
        assert!(lvl("/Users/u/Library/Python/3.9/lib/python/site-packages"));
        assert!(lvl("/Users/u/Library/Python"));
        assert!(lvl("/Users/u/.local/lib"));
        assert!(!lvl(
            "/Users/u/Library/Python/3.9/lib/python/site-packages/requests"
        ));
        assert!(!lvl("/Users/u/projects"));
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
            "/Users/u/.npm/_npx/0a/node_modules/x/index.js",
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
