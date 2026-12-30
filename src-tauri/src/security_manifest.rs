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
        let comps = folded_components(p);
        if comps.len() <= self.folder.len()
            || !self.folder.iter().zip(&comps).all(|(g, c)| glob_name(g, c))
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
    out.dedup();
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

/// Drop the rows that lie inside another row of `rows` or that a pattern of
/// `globs` covers. What the list blocks stays the same.
fn prune_covered(rows: &mut Vec<PathBuf>, globs: &[StartupCodeFolder]) {
    let key = |p: &Path| -> String { folded_components(p).join("/") };
    let all: std::collections::HashSet<String> = rows.iter().map(|r| key(r)).collect();
    let mut seen = std::collections::HashSet::new();
    rows.retain(|r| {
        let k = key(r);
        let under_another = r.ancestors().skip(1).any(|a| all.contains(&key(a)));
        let first = seen.insert(k);
        first && !under_another && !globs.iter().any(|g| g.covers(r))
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
/// Variables whose value lists folders programs or shell functions are
/// loaded from (zsh's `path`/`fpath` arrays and fish's universal list too).
const PATH_LIST_VARS: &[&str] = &["PATH", "FPATH", "path", "fpath", "fish_user_paths"];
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

/// At most this many values one startup-file word expands to.
const MAX_ALTERNATIVES: usize = 16;

/// Every value `a` followed by every value `b`, capped.
fn joined(a: &[String], b: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for x in a {
        for y in b {
            if out.len() < MAX_ALTERNATIVES {
                out.push(format!("{x}{y}"));
            }
        }
    }
    out
}

/// A zsh history modifier (`:h`, `:t`, `:A`) applied to `v`.
fn shell_modifier(v: &str, m: char) -> String {
    let p = Path::new(v);
    match m {
        'h' => p
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
        't' => p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        'r' => match v.rfind('.') {
            Some(i) if !v[i..].contains('/') => v[..i].to_string(),
            _ => v.to_string(),
        },
        _ => v.to_string(),
    }
}

/// The values a word of a startup file's value can take, expanded with
/// `known` the way the shell would (`$NAME`, `${NAME}`, `${NAME:-word}`,
/// `${NAME:+word}`, zsh's `${NAME:h}`, `~` at the start, `{a,b}`). A
/// reference that may be unset counts both ways. Empty when the value runs
/// a command or names a variable that is not known.
fn expand_shell_value(raw: &str, known: &dyn Fn(&str) -> Vec<String>) -> Vec<String> {
    fn word(
        chars: &[char],
        i: &mut usize,
        known: &dyn Fn(&str) -> Vec<String>,
        end: Option<char>,
    ) -> Option<Vec<String>> {
        let first = *i;
        let mut outs = vec![String::new()];
        let mut quote: Option<char> = None;
        let push = |outs: &mut Vec<String>, s: &str| {
            for o in outs.iter_mut() {
                o.push_str(s);
            }
        };
        while *i < chars.len() {
            let c = chars[*i];
            if quote.is_none() && Some(c) == end {
                return Some(outs);
            }
            match c {
                '\'' if quote.is_none() => {
                    *i += 1;
                    let mut lit = String::new();
                    while *i < chars.len() && chars[*i] != '\'' {
                        lit.push(chars[*i]);
                        *i += 1;
                    }
                    push(&mut outs, &lit);
                }
                '"' if quote.is_none() => quote = Some('"'),
                '"' if quote == Some('"') => quote = None,
                '`' => return None,
                '\\' => {
                    *i += 1;
                    if let Some(&n) = chars.get(*i) {
                        push(&mut outs, &n.to_string());
                    }
                }
                '~' if *i == first && quote.is_none() => {
                    let home = known("HOME");
                    match home.first() {
                        Some(h) if chars.get(*i + 1).is_none_or(|n| *n == '/') => {
                            push(&mut outs, h)
                        }
                        _ => return None,
                    }
                }
                '{' if quote.is_none() => match brace_parts(chars, *i) {
                    Some((parts, close)) => {
                        let mut alts = Vec::new();
                        for part in parts {
                            let mut j = 0;
                            alts.extend(word(&part, &mut j, known, None)?);
                        }
                        outs = joined(&outs, &alts);
                        *i = close;
                    }
                    None => push(&mut outs, "{"),
                },
                '$' => {
                    *i += 1;
                    let braced = chars.get(*i) == Some(&'{');
                    if braced {
                        *i += 1;
                        // zsh's name for the file being read.
                        for idiom in ["(%):-%x}", "(%):-%N}"] {
                            let n = idiom.chars().count();
                            if chars
                                .get(*i..*i + n)
                                .is_some_and(|w| w.iter().copied().eq(idiom.chars()))
                            {
                                *i += n - 1;
                                let vals = known("0");
                                if vals.is_empty() {
                                    return None;
                                }
                                outs = joined(&outs, &vals);
                                break;
                            }
                        }
                        if chars.get(*i) == Some(&'}') {
                            *i += 1;
                            continue;
                        }
                    } else if chars.get(*i) == Some(&'(') {
                        return None;
                    }
                    let start = *i;
                    while *i < chars.len()
                        && (chars[*i].is_ascii_alphanumeric() || chars[*i] == '_')
                    {
                        *i += 1;
                    }
                    let name: String = chars[start..*i].iter().collect();
                    if name.is_empty() {
                        return None;
                    }
                    let mut vals: Vec<String> =
                        known(&name).into_iter().filter(|v| !v.is_empty()).collect();
                    if !braced {
                        if vals.is_empty() {
                            return None;
                        }
                        outs = joined(&outs, &vals);
                        continue;
                    }
                    // zsh modifiers: `${0:A:h}`.
                    while chars.get(*i) == Some(&':')
                        && chars.get(*i + 1).is_some_and(|m| "AaPhtre".contains(*m))
                    {
                        let m = chars[*i + 1];
                        vals = vals.iter().map(|v| shell_modifier(v, m)).collect();
                        *i += 2;
                    }
                    let alts = match (chars.get(*i), chars.get(*i + 1)) {
                        (Some('}'), _) => vals,
                        (Some(':'), Some('-' | '=')) | (Some('-' | '='), _) => {
                            *i += if chars[*i] == ':' { 2 } else { 1 };
                            let fallback = word(chars, i, known, Some('}'))?;
                            vals.into_iter().chain(fallback).collect()
                        }
                        (Some(':'), Some('+')) | (Some('+'), _) => {
                            *i += if chars[*i] == ':' { 2 } else { 1 };
                            let close = matching_close(chars, *i)?;
                            // Set: the word; unset: nothing. Both may hold.
                            let mut alts =
                                word(&chars[*i..close], &mut 0, known, None).unwrap_or_default();
                            alts.push(String::new());
                            *i = close;
                            alts
                        }
                        _ => return None,
                    };
                    if chars.get(*i) != Some(&'}') || alts.is_empty() {
                        return None;
                    }
                    outs = joined(&outs, &alts);
                }
                c => push(&mut outs, &c.to_string()),
            }
            *i += 1;
        }
        (end.is_none() && quote.is_none()).then_some(outs)
    }
    let chars: Vec<char> = raw.chars().collect();
    let mut out = word(&chars, &mut 0, known, None).unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    out.retain(|v| seen.insert(v.clone()));
    out
}

/// The index of the `}` that closes a `${` whose word starts at `from`.
fn matching_close(chars: &[char], from: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for (j, &c) in chars.iter().enumerate().skip(from) {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"') => quote = Some(c),
            (None, '{') => depth += 1,
            (None, '}') if depth == 0 => return Some(j),
            (None, '}') => depth -= 1,
            _ => {}
        }
    }
    None
}

/// The comma-separated parts of a brace expansion `{a,b}` starting at
/// `chars[open]`, and the index of its closing brace. None when it is no
/// such expansion (one part, or not closed).
fn brace_parts(chars: &[char], open: usize) -> Option<(Vec<Vec<char>>, usize)> {
    let mut parts = vec![Vec::new()];
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for (j, &c) in chars.iter().enumerate().skip(open + 1) {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (None, '\'' | '"') => quote = Some(c),
            (None, '{') => depth += 1,
            (None, '}') if depth == 0 => {
                return (parts.len() > 1).then_some((parts, j));
            }
            (None, '}') => depth -= 1,
            (None, ',') if depth == 0 => {
                parts.push(Vec::new());
                continue;
            }
            (None, c) if c.is_whitespace() => return None,
            _ => {}
        }
        parts.last_mut()?.push(c);
    }
    None
}

/// A shell word: quoted and unquoted parts joined in any order.
const SHELL_WORD: &str = r#"(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|)'"]+)+"#;

/// `NAME=value` and `NAME+=value` assignments (also after `export`,
/// `typeset` and the like) and fish's `set -gx NAME value` in a shell or fish
/// startup file for the names in `wanted` (every name when it is empty),
/// with their raw values.
fn shell_assignments<'a>(text: &'a str, wanted: &[&str]) -> Vec<(&'a str, &'a str)> {
    static SH: OnceLock<regex::Regex> = OnceLock::new();
    static WORDS: OnceLock<regex::Regex> = OnceLock::new();
    let sh = SH.get_or_init(|| {
        crate::fixed::fixed_regex!(&format!(
            r#"(?:^|[\s;&|(){{}}])([A-Za-z_][A-Za-z0-9_]*)\+?=({SHELL_WORD})"#
        ))
    });
    let words = WORDS.get_or_init(|| {
        crate::fixed::fixed_regex!(r#"(?:^|[\s;&|(){}])(?:setenv|set(?:\s+-[A-Za-z]+)+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+("[^"]*"|'[^']*'|[^\s;&|)]+)"#)
    });
    let mut out = Vec::new();
    for line in text.lines().take(20_000) {
        for re in [sh, words] {
            for c in re.captures_iter(line) {
                let (Some(n), Some(v)) = (c.get(1), c.get(2)) else {
                    continue;
                };
                if wanted.is_empty() || wanted.contains(&n.as_str()) {
                    out.push((n.as_str(), v.as_str()));
                }
            }
        }
    }
    out
}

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

/// The words of a shell list, split at blanks outside quotes, as written.
fn shell_words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for c in s.chars() {
        match (quote, c) {
            (None, '"' | '\'') => {
                quote = Some(c);
                cur.push(c);
            }
            (Some(q), _) if c == q => {
                quote = None;
                cur.push(c);
            }
            (None, c) if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// A `:`-separated list value split into its entries (a `:` inside `${...}`
/// belongs to the expansion), with double quotes, which only group, removed.
fn list_entries(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let (mut depth, mut single) = (0usize, false);
    for c in raw.chars() {
        match c {
            '\'' => {
                single = !single;
                cur.push(c);
            }
            '"' if !single => {}
            '{' => {
                depth += 1;
                cur.push(c);
            }
            '}' => {
                depth = depth.saturating_sub(1);
                cur.push(c);
            }
            ':' if depth == 0 && !single => out.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    out.push(cur);
    out.retain(|e| !e.is_empty());
    out
}

/// Raw entries of the folder lists a startup file sets: `PATH`/`FPATH`
/// assignments, zsh's `path=(...)`/`fpath+=(...)` arrays, fish's `set PATH`
/// and `fish_add_path`.
fn path_list_entries(text: &str) -> Vec<String> {
    static ARRAY: OnceLock<regex::Regex> = OnceLock::new();
    static FISH: OnceLock<regex::Regex> = OnceLock::new();
    let array = ARRAY.get_or_init(|| {
        crate::fixed::fixed_regex!(r"(?:^|[\s;&|(){}])(?:path|fpath|PATH|FPATH)\+?=\(([^)]*)\)")
    });
    let fish = FISH.get_or_init(|| {
        crate::fixed::fixed_regex!(r"(?:^|[\s;&|(){}])(?:fish_add_path|set(?:\s+-[A-Za-z]+)+\s+(?:PATH|fish_user_paths))((?:[ \t]+[^\s;&|)]+)+)")
    });
    let mut out = Vec::new();
    for (_, raw) in shell_assignments(text, PATH_LIST_VARS) {
        if !raw.starts_with('(') {
            out.extend(list_entries(raw));
        }
    }
    for line in text.lines().take(20_000) {
        for c in array.captures_iter(line).chain(fish.captures_iter(line)) {
            if let Some(m) = c.get(1) {
                out.extend(
                    shell_words(m.as_str())
                        .into_iter()
                        .filter(|w| !w.starts_with('-')),
                );
            }
        }
    }
    out
}

/// Raw arguments of the `source` and `.` commands in a shell startup file.
fn source_targets(text: &str) -> Vec<&str> {
    static SOURCE: OnceLock<regex::Regex> = OnceLock::new();
    let re = SOURCE.get_or_init(|| {
        crate::fixed::fixed_regex!(&format!(
            r#"(?:^|[;&|(){{}}]|\b(?:then|do|else)\s)\s*(?:builtin\s+|command\s+)?(?:source|\\?\.)\s+({SHELL_WORD})"#
        ))
    });
    text.lines()
        .take(20_000)
        .flat_map(|l| {
            re.captures_iter(l)
                .filter_map(|c| c.get(1))
                .collect::<Vec<_>>()
        })
        .map(|m| m.as_str())
        .collect()
}

/// `text` with every backslash-newline pair removed, as the shell joins a
/// line continued with `\`.
fn joined_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let slashes = body.chars().rev().take_while(|c| *c == '\\').count();
        if slashes % 2 == 1 && line.ends_with('\n') {
            out.push_str(&body[..body.len() - 1]);
        } else {
            out.push_str(line);
        }
    }
    out
}

/// The words a `for NAME in WORDS` or zsh `for NAME (WORDS)` loop gives its
/// variable, raw, with zsh glob qualifiers (`*.zsh(N)`) removed.
fn loop_assignments(text: &str) -> Vec<(&str, String)> {
    static LOOP: OnceLock<regex::Regex> = OnceLock::new();
    let re = LOOP.get_or_init(|| {
        crate::fixed::fixed_regex!(
            r"(?:^|[\s;&|(){}])for\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\s+in\s+|\()"
        )
    });
    let mut out = Vec::new();
    for line in text.lines().take(20_000) {
        for c in re.captures_iter(line) {
            let (Some(all), Some(name)) = (c.get(0), c.get(1)) else {
                continue;
            };
            let rest = &line[all.end()..];
            let list = if all.as_str().ends_with('(') {
                let mut depth = 1usize;
                let end = rest
                    .char_indices()
                    .find(|(_, ch)| {
                        match ch {
                            '(' => depth += 1,
                            ')' => depth -= 1,
                            _ => {}
                        }
                        depth == 0
                    })
                    .map_or(rest.len(), |(j, _)| j);
                &rest[..end]
            } else {
                let end = rest.find([';', '\n']).unwrap_or(rest.len());
                let list = &rest[..end];
                list.find(" do ").map_or(list, |j| &list[..j])
            };
            for w in shell_words(list) {
                out.push((name.as_str(), without_glob_qualifier(&w)));
            }
        }
    }
    out
}

/// A glob word without a trailing zsh qualifier (`(N)`, `(.N)`, `(-.)`).
fn without_glob_qualifier(w: &str) -> String {
    let tail_start = w.rfind('/').map_or(0, |i| i + 1);
    let tail = &w[tail_start..];
    match tail.rfind('(') {
        Some(j) if tail.ends_with(')') && tail[..j].contains(['*', '?', '[']) => {
            w[..tail_start + j].to_string()
        }
        _ => w.to_string(),
    }
}

/// What a startup file sources through a command's output (`source <(cat
/// f)`, `eval "$(cat f)"`, `source <(/path/tool init)`): the files `cat`
/// prints, or the program that prints the code, raw.
fn substituted_sources(text: &str) -> Vec<&str> {
    static SUB: OnceLock<regex::Regex> = OnceLock::new();
    let re = SUB.get_or_init(|| {
        crate::fixed::fixed_regex!(
            r#"(?:^|[\s;&|(){}])(?:source|\.|eval)\s+["']?(?:<|\$)\(\s*([^)]*)\)"#
        )
    });
    let mut out = Vec::new();
    for line in text.lines().take(20_000) {
        for c in re.captures_iter(line) {
            let Some(cmd) = c.get(1) else {
                continue;
            };
            let words: Vec<&str> = cmd.as_str().split_whitespace().collect();
            let Some(first) = words.first() else {
                continue;
            };
            if *first == "cat" || first.ends_with("/cat") {
                out.extend(words[1..].iter().filter(|w| !w.starts_with('-')));
            } else if first.contains('/') {
                out.push(*first);
            }
        }
    }
    out
}

/// Folders zsh plugin managers are told to keep plugins in through
/// `zstyle` (`zstyle ':znap:*' repos-dir ~/plugins`), raw.
fn zstyle_folders(text: &str) -> Vec<&str> {
    static ZSTYLE: OnceLock<regex::Regex> = OnceLock::new();
    let re = ZSTYLE.get_or_init(|| {
        crate::fixed::fixed_regex!(&format!(
            r#"(?:^|[\s;&|(){{}}])zstyle\s+(?:-\S+\s+)*(?:'[^']*'|"[^"]*"|\S+)\s+([A-Za-z0-9_-]*(?:dir|home|path)[A-Za-z0-9_-]*)\s+({SHELL_WORD})"#
        ))
    });
    text.lines()
        .take(20_000)
        .flat_map(|l| {
            re.captures_iter(l)
                .filter_map(|c| c.get(2))
                .collect::<Vec<_>>()
        })
        .map(|m| m.as_str())
        .collect()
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
/// folders, programs)`, raw. Keys are matched without case, the way git
/// reads them.
fn git_config_names(text: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    // Keys whose value is a command git runs (its first word the program).
    const PROGRAM_KEYS: &[(&str, &str)] = &[
        ("core", "fsmonitor"),
        ("core", "sshcommand"),
        ("core", "editor"),
        ("core", "pager"),
        ("core", "askpass"),
        ("core", "gitproxy"),
        ("sequence", "editor"),
        ("gpg", "program"),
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
        ("interactive", "difffilter"),
        ("browser", "cmd"),
        ("browser", "path"),
        ("man", "cmd"),
        ("man", "path"),
        ("web", "browser"),
        ("uploadpack", "packobjectshook"),
        ("alias", "*"),
        ("pager", "*"),
    ];
    let (mut includes, mut folders, mut programs) = (Vec::new(), Vec::new(), Vec::new());
    let mut section = String::new();
    for line in text.lines().take(20_000) {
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
            (s, k)
                if PROGRAM_KEYS
                    .iter()
                    .any(|(ps, pk)| *ps == s && (*pk == k || *pk == "*")) =>
            {
                // A value starting with `!` is a shell command line.
                let command = value.strip_prefix('!').unwrap_or(&value).trim();
                if let Some(first) = shell_words(command).into_iter().next() {
                    programs.push(first);
                }
            }
            _ => {}
        }
    }
    (includes, folders, programs)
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
/// shells and git do. None when it is missing or unreadable.
fn startup_text(f: &Path) -> Option<String> {
    let real = std::fs::canonicalize(f).ok()?;
    let bytes = crate::agent::safe_io::read(&real, STARTUP_FILE_MAX).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Up to 64 entries of folder `dir`, sorted, for the folders whose files a
/// startup file sources one by one.
fn files_in(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = rd.flatten().take(64).map(|e| e.path()).collect();
    out.sort();
    out
}

/// At most this many values are kept for one variable.
const MAX_VALUES: usize = 16;

/// The files a named startup file stands for: itself, or the entries of
/// its folder a `*` in its name matches.
fn startup_files_named(p: &Path) -> Vec<PathBuf> {
    let Some(name) = p.file_name().map(|n| n.to_string_lossy().into_owned()) else {
        return Vec::new();
    };
    let Some(dir) = p.parent() else {
        return Vec::new();
    };
    if dir.to_string_lossy().contains('*') {
        return Vec::new();
    }
    if !name.contains('*') {
        return vec![p.to_path_buf()];
    }
    let glob = fold_name(&name);
    files_in(dir)
        .into_iter()
        .filter(|f| {
            f.file_name()
                .is_some_and(|n| glob_name(&glob, &fold_name(&n.to_string_lossy())))
        })
        .collect()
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
/// startup files from, and what those files and git's config files name:
/// the folders put on `PATH` or `fpath`, the files sourced, git's included
/// files, hook and template folders and programs.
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
    /// Other folders named as program, hook or plug-in folders.
    named_dirs: Vec<PathBuf>,
    /// Files named as code to source, include or run.
    named_files: Vec<PathBuf>,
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
            named_dirs: Vec::new(),
            named_files: Vec::new(),
        }
    }

    fn read(
        home: Option<&Path>,
        groups: &[RunsLaterGroup],
        env: &dyn Fn(&str) -> Option<OsString>,
    ) -> Self {
        let mut wanted: Vec<&str> = vec!["ZDOTDIR", "GIT_CONFIG_GLOBAL"];
        wanted.extend(XDG_VARS.iter().map(|(v, _)| *v));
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
        let mut files: Vec<PathBuf> = SYSTEM_STARTUP_FILES.iter().map(PathBuf::from).collect();
        if let Some(h) = home {
            files.extend(HOME_STARTUP_FILES.iter().map(|f| h.join(f)));
            for d in HOME_STARTUP_FOLDERS {
                files.extend(files_in(&h.join(d)));
            }
        }
        let mut read: Vec<PathBuf> = Vec::new();
        // zsh reads the next files from the ZDOTDIR an earlier one set, and a
        // sourced file may set or source more.
        for _ in 0..6 {
            v.zsh_dirs = v.zsh_candidates();
            for d in &v.zsh_dirs {
                files.extend(ZSH_STARTUP_FILES.iter().map(|f| d.join(f)));
                for sub in ZSH_STARTUP_FOLDERS {
                    files.extend(files_in(&d.join(sub)));
                }
            }
            files.extend(v.named_files.iter().flat_map(|f| startup_files_named(f)));
            let mut fresh: Vec<PathBuf> = Vec::new();
            for f in &files {
                if !read.contains(f) && !fresh.contains(f) {
                    fresh.push(f.clone());
                }
            }
            if fresh.is_empty() || read.len() >= STARTUP_FILES_READ_MAX {
                break;
            }
            for f in fresh {
                if read.len() >= STARTUP_FILES_READ_MAX {
                    break;
                }
                read.push(f.clone());
                if let Some(text) = startup_text(&f) {
                    v.take_shell_file(&text, &f);
                }
            }
        }
        v.zsh_dirs = v.zsh_candidates();
        v.read_system_paths();
        v.read_npm_prefix();
        v.read_git_configs(STARTUP_FILES_READ_MAX.saturating_sub(read.len()).max(16));
        v
    }

    /// What one shell startup file at `file` assigns (to any name, a loop
    /// variable included), puts on `PATH` and sources. Continued lines are
    /// joined first, and assignments are taken in file order, twice, so a
    /// helper set after its first use still counts.
    fn take_shell_file(&mut self, text: &str, file: &Path) {
        let text = joined_lines(text);
        let text = text.as_str();
        self.current = Some(file.to_path_buf());
        let at = |s: &str| s.as_ptr() as usize - text.as_ptr() as usize;
        let mut assigned: Vec<(usize, &str, String)> = shell_assignments(text, &[])
            .into_iter()
            .chain(default_assignments(text, &[]))
            .map(|(n, raw)| (at(raw), n, raw.to_string()))
            .chain(
                loop_assignments(text)
                    .into_iter()
                    .map(|(n, raw)| (at(n), n, raw)),
            )
            .collect();
        assigned.sort_by_key(|(off, _, _)| *off);
        for _ in 0..2 {
            for (_, name, raw) in &assigned {
                for val in expand_shell_value(raw, &|n| self.known(n)) {
                    self.add(name, &val);
                }
            }
        }
        for raw in path_list_entries(text) {
            for p in self.absolute_list(&raw) {
                push_new(&mut self.path_dirs, p);
            }
        }
        for raw in zstyle_folders(text) {
            for p in self.absolute(raw) {
                push_new(&mut self.named_dirs, p);
            }
        }
        for raw in source_targets(text)
            .into_iter()
            .chain(substituted_sources(text))
        {
            for p in self.absolute(raw) {
                push_new(&mut self.named_files, widened_glob(&p));
            }
        }
        self.current = None;
    }

    /// `raw` expanded the way a startup file's shell would: every value it
    /// may take that is an absolute path.
    fn absolute(&self, raw: &str) -> Vec<PathBuf> {
        expand_shell_value(raw, &|n| self.known(n))
            .into_iter()
            .filter_map(|val| {
                let p = Path::new(val.trim());
                p.is_absolute().then(|| lexical_path(p))
            })
            .collect()
    }

    /// One entry of a `:` list, expanded: every absolute folder it may add
    /// (an expansion may itself hold a `:`).
    fn absolute_list(&self, raw: &str) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for val in expand_shell_value(raw, &|n| self.known(n)) {
            for piece in val.split(':') {
                let p = Path::new(piece.trim());
                if p.is_absolute() {
                    push_new(&mut out, lexical_path(p));
                }
            }
        }
        out
    }

    /// The folders `/etc/paths` and `/etc/paths.d` put on the login `PATH`.
    fn read_system_paths(&mut self) {
        let lists = std::iter::once(PathBuf::from(SYSTEM_PATH_FILES))
            .chain(files_in(Path::new(SYSTEM_PATH_FOLDER)));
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

    /// What git's system and user config files, and the files they include,
    /// name: included files, hook and template folders, and programs.
    fn read_git_configs(&mut self, budget: usize) {
        let mut todo: Vec<PathBuf> = GIT_SYSTEM_CONFIGS.iter().map(PathBuf::from).collect();
        if let Some(h) = &self.home {
            todo.extend(GIT_HOME_CONFIGS.iter().map(|f| h.join(f)));
        }
        for x in self.values.get("XDG_CONFIG_HOME").into_iter().flatten() {
            todo.push(x.join("git/config"));
        }
        todo.extend(
            self.values
                .get("GIT_CONFIG_GLOBAL")
                .into_iter()
                .flatten()
                .cloned(),
        );
        let mut done: Vec<PathBuf> = Vec::new();
        while let Some(f) = todo.pop() {
            if done.contains(&f) {
                continue;
            }
            if done.len() >= budget {
                break;
            }
            done.push(f.clone());
            let Some(text) = startup_text(&f) else {
                continue;
            };
            let (includes, folders, programs) = git_config_names(&text);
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
            let programs: Vec<PathBuf> = programs.iter().flat_map(|r| self.absolute(r)).collect();
            for p in included {
                push_new(&mut self.named_files, p.clone());
                todo.push(p);
            }
            for p in folders {
                push_new(&mut self.named_dirs, p);
            }
            for p in programs {
                push_new(&mut self.named_files, p);
            }
        }
    }

    /// The values `name` may hold in a startup file: home, the account
    /// name, the file being read for `0`, else what was assigned. The folder
    /// lists (`PATH`) count as unknown, so only the entries a file adds to
    /// them are read.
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
            n if PATH_LIST_VARS.contains(&n) => Vec::new(),
            n => self.strings.get(n).cloned().unwrap_or_default(),
        }
    }

    /// Record that `name` may hold `value`; each absolute entry of it (a
    /// `:` list, as `GOPATH`) is a folder the variable may name.
    fn add(&mut self, name: &str, value: &str) {
        let texts = self.strings.entry(name.to_string()).or_default();
        if texts.len() < MAX_VALUES && !texts.iter().any(|t| t == value) {
            texts.push(value.to_string());
        }
        for piece in value.split(':') {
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
        !self.too_wide(p, false) && !user_folder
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

/// `p` cannot be locked for one tool's sake: `/`, home or a folder above it,
/// one of home's own user folders or a folder many tools share.
fn too_wide_to_lock(p: &Path, home: Option<&Path>) -> bool {
    if p.parent().is_none() {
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
    project: Option<PathBuf>,
    budget: usize,
    /// Folders known to be, or not to be, links.
    linked: std::collections::HashMap<PathBuf, bool>,
    targets: Vec<PathBuf>,
    passed: Vec<PathBuf>,
}

impl<'a> LinkScan<'a> {
    fn new(home: Option<&'a Path>, rows: &'a ProtectedRows, project: Option<&Path>) -> Self {
        LinkScan {
            home,
            rows,
            project: project.map(Path::to_path_buf),
            budget: LINK_SCAN_MAX,
            linked: Default::default(),
            targets: Vec::new(),
            passed: Vec::new(),
        }
    }

    /// True when a folder between `base` and `p` (both lexical) is a link,
    /// so `p` may lead elsewhere.
    fn has_link_above(&mut self, p: &Path, base: &Path) -> bool {
        for a in p.ancestors().skip(1) {
            if !a.starts_with(base) || a == base {
                return false;
            }
            let link = *self.linked.entry(a.to_path_buf()).or_insert_with(|| {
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
    fn run(&mut self, programs: &[PathBuf]) {
        let home = self.home;
        let is_program = |d: &Path| {
            home.is_some_and(|h| d.starts_with(h))
                && (programs.iter().any(|p| p == d)
                    || d.file_name()
                        .is_some_and(|n| ["bin", "sbin", "shims"].contains(&&*n.to_string_lossy())))
        };
        let mut roots: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
        for r in self.rows.write.iter().chain(&self.rows.sandbox_deny) {
            if std::fs::symlink_metadata(r).is_ok_and(|m| m.is_dir()) {
                roots.push((r.clone(), r.clone(), is_program(r)));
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
                        let program = is_program(&p);
                        roots.push((p, base.clone(), program));
                    }
                }
            }
        }
        // Program folders first, so the budget covers them; each folder once.
        roots.sort_by_key(|(_, _, program)| !*program);
        let mut done = std::collections::HashSet::new();
        for (root, base, program) in roots {
            if self.budget == 0 {
                break;
            }
            if done.insert(root.clone()) {
                self.scan(&root, &base, program);
            }
        }
    }

    fn scan(&mut self, root: &Path, base: &Path, program: bool) {
        let mut todo = vec![(root.to_path_buf(), 0usize)];
        let mut seen = 0usize;
        while let Some((dir, depth)) = todo.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for e in rd.flatten() {
                if self.budget == 0 || seen >= LINK_SCAN_PER_FOLDER {
                    return;
                }
                self.budget -= 1;
                seen += 1;
                let Ok(kind) = e.file_type() else {
                    continue;
                };
                let p = e.path();
                if kind.is_symlink() {
                    self.follow(&p, base, program);
                } else if program && kind.is_file() {
                    self.code_of(&p);
                } else if kind.is_dir() && !program && depth + 1 < LINK_SCAN_DEPTH {
                    todo.push((p, depth + 1));
                }
            }
        }
    }

    /// The link `p` in a protected folder whose base is `base`.
    fn follow(&mut self, p: &Path, base: &Path, program: bool) {
        // One step that stays inside the protected folder needs no more.
        if let Ok(to) = std::fs::read_link(p) {
            let lexical = lexical_path(&p.parent().unwrap_or(p).join(&to));
            if lexical.starts_with(base) && !self.has_link_above(&lexical, base) {
                return;
            }
        }
        let (real, passed) = link_chain(p);
        for l in passed {
            if l != p && !self.rows.cage_blocks_write(&l) {
                push_new(&mut self.passed, l);
            }
        }
        self.keep(real.clone());
        if program {
            if let Some(dir) = real.parent().filter(|d| in_tool_area(d, self.home)) {
                self.keep(dir.to_path_buf());
            }
            self.code_of(p);
        }
    }

    /// The code the program at `p` runs, where it lies in a tool's folders.
    fn code_of(&mut self, p: &Path) {
        for f in crate::programs::code_folders(p, self.home) {
            if in_tool_area(&f, self.home) {
                self.keep(f);
            }
        }
    }

    fn keep(&mut self, p: PathBuf) {
        let in_project = self.project.as_deref().is_some_and(|r| path_under(&p, r));
        if !in_project
            && !too_wide_to_lock(&p, self.home)
            && user_can_change(&p)
            && !self.rows.cage_blocks_write(&p)
        {
            push_new(&mut self.targets, p);
        }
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
        for d in vars.path_dirs.iter().filter(|d| !in_project(d)) {
            if vars.keeps_folder(d) {
                rows.add(d.clone(), &named, &mut globs);
                rows.program_dirs.push(d.clone());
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
            // A recursive glob covers its whole folder.
            let comps = raw_components(f);
            if let Some(i) = comps.iter().position(|c| c.contains("**")) {
                let dir = comps[..i].iter().fold(PathBuf::from("/"), |p, c| p.join(c));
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
        let mut scan = LinkScan::new(home, &partial, project);
        scan.run(&later.program_dirs);
        let (targets, passed) = (scan.targets, scan.passed);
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
    fn startup_file_values_expand_like_the_shell_or_are_skipped() {
        let known = |n: &str| -> Vec<String> {
            match n {
                "HOME" => vec!["/Users/u".to_string()],
                "SET" => vec!["/x".to_string()],
                "0" => vec!["/Users/u/.zsh/plugin/p.zsh".to_string()],
                _ => Vec::new(),
            }
        };
        let e = |s: &str| expand_shell_value(s, &known);
        let one = |s: &str| vec![s.to_string()];
        assert_eq!(e("$HOME/.config/zsh"), one("/Users/u/.config/zsh"));
        assert_eq!(e("\"${HOME}/z sh\""), one("/Users/u/z sh"));
        assert_eq!(e("~/dots"), one("/Users/u/dots"));
        assert_eq!(
            e("${XDG_CONFIG_HOME:-$HOME/.config}/zsh"),
            one("/Users/u/.config/zsh")
        );
        // A variable that may be unset counts both ways.
        assert_eq!(
            e("${SET:-/y}/a"),
            vec!["/x/a".to_string(), "/y/a".to_string()]
        );
        assert_eq!(e("'$HOME'"), one("$HOME"));
        // `${X:+word}`: the word when set, nothing when not.
        assert_eq!(
            e("${SET:+${SET}:}/b"),
            vec!["/x:/b".to_string(), "/b".to_string()]
        );
        assert_eq!(e("${PATH:+${PATH}:}/b"), one("/b"));
        // zsh's name for the file being read, with its modifiers.
        assert_eq!(e("${0:A:h}/lib.zsh"), one("/Users/u/.zsh/plugin/lib.zsh"));
        assert_eq!(e("${${(%):-%x}:h}"), Vec::<String>::new());
        assert_eq!(e("${(%):-%x}"), one("/Users/u/.zsh/plugin/p.zsh"));
        // Brace expansion.
        assert_eq!(
            e("~/.{aliases,functions}"),
            vec![
                "/Users/u/.aliases".to_string(),
                "/Users/u/.functions".to_string()
            ]
        );
        for skipped in [
            "$(brew --prefix)/z",
            "`pwd`",
            "$UNKNOWN/z",
            "${UNKNOWN}",
            "\"open",
        ] {
            assert!(e(skipped).is_empty(), "{skipped}");
        }
        let text = "[[ -z $ZDOTDIR ]] && export ZDOTDIR=\"$HOME/.zsh.d\"\n\
                    typeset -x RUSTUP_HOME=~/r OTHER=1\nset -gx VOLTA_HOME /v\n# ZDOTDIR=no\n";
        let got = shell_assignments(text, &["ZDOTDIR", "RUSTUP_HOME", "VOLTA_HOME"]);
        assert_eq!(
            got,
            vec![
                ("ZDOTDIR", "\"$HOME/.zsh.d\""),
                ("RUSTUP_HOME", "~/r"),
                ("VOLTA_HOME", "/v"),
                ("ZDOTDIR", "no"),
            ]
        );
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
        let mut got: Vec<(&str, &str)> = shell_assignments(text, &["ZDOTDIR"]);
        got.extend(default_assignments(text, &["ZDOTDIR", "XDG_CONFIG_HOME"]));
        let known = |n: &str| -> Vec<String> {
            (n == "HOME")
                .then(|| "/h".to_string())
                .into_iter()
                .collect()
        };
        let mut values: Vec<String> = got
            .iter()
            .flat_map(|(_, raw)| expand_shell_value(raw, &known))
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
