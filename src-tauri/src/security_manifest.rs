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
use std::ffi::OsStr;
use std::path::{Component, Path};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

/// Format characters HFS+ leaves out of name comparisons.
fn is_ignorable(c: char) -> bool {
    matches!(c as u32, 0x200C..=0x200F | 0x202A..=0x202E | 0x206A..=0x206F | 0xFEFF)
}

/// A file name folded so that every spelling macOS treats as the same name
/// folds to the same string: canonical decomposition, full case folding
/// (`ſ`→`s`, `K`→`k`, `ﬁ`→`fi`) and the HFS+-ignored characters removed. It errs
/// toward calling names equal, so use it for deny checks only, never to decide
/// that a path is allowed.
pub fn fold_name(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    let folded: String = s
        .nfd()
        .filter(|c| !is_ignorable(*c))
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
        for n in [".zſhenv", ".ba\u{17F}hrc", ".\u{212A}ube", ".zsh\u{200D}rc"] {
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
