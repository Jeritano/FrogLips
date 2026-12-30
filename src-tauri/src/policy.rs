//! Per-project policy support.
//!
//! When the active chat workspace cwd lives inside a directory that
//! contains a `.froglips/policy.json` file, that policy overrides the
//! session-only approval state for shell/write tool calls.
//!
//! All fields in the schema are optional. A field that is omitted means
//! "inherit the existing session/global behaviour" — the evaluator returns
//! `NeedsConfirm` for anything not explicitly allowed and never auto-denies
//! unless the corresponding deny list is present.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::util::lexically_normalize;

const POLICY_DIR: &str = ".froglips";
const POLICY_FILE: &str = "policy.json";

/// Mirror of `.froglips/policy.json`. Every field is optional — see module
/// docs for the inheritance semantics.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct ProjectPolicy {
    #[serde(default)]
    pub schema: Option<u32>,
    /// Routine commands a user-level policy approves ("git status", or a
    /// program name for all of its routine forms). Matched in the renderer
    /// against its list of routine commands (shell-approvals.ts); a command
    /// outside that list always asks.
    #[serde(default)]
    pub allowed_shell_prefixes: Option<Vec<String>>,
    #[serde(default)]
    pub allowed_write_paths: Option<Vec<String>>,
    #[serde(default)]
    pub denied_write_paths: Option<Vec<String>>,
    #[serde(default)]
    pub auto_approve_dangerous_tools: Option<Vec<String>>,
    #[serde(default)]
    pub notes: Option<String>,
    /// Filesystem path the policy was loaded from. Filled by `load_for_cwd`
    /// so the frontend can show "Policy: <path>" to the user.
    #[serde(default)]
    pub source_path: Option<String>,
    /// Policies further up the tree whose deny rules were added to this one's.
    /// Filled by `load_for_cwd`; never read from a policy file.
    #[serde(default, skip_deserializing)]
    pub inherited_from: Option<Vec<String>>,
}

/// Policy verdict for a tool call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Decision {
    /// Skip the confirmation prompt — execute directly.
    Auto,
    /// Fall through to the existing confirmation gate.
    NeedsConfirm,
    /// Refuse to execute. Surfaced to the agent as a tool error.
    Denied,
}

pub type WriteDecision = Decision;

/// The policy that applies in `cwd`. `None` when nothing applies.
///
/// The closest `.froglips/policy.json` at or above `cwd` is the project's
/// policy: its settings apply when it can be honored. Every honored policy
/// further up adds its `denied_write_paths`, so a nested project (a clone ships
/// its own files, owned by whoever cloned it) can add deny rules but never
/// switch off those above it. When the closest file can't be honored, only the
/// deny rules of the policies above apply, none of what they allow.
///
/// A file is honored only when it and its `.trusted` marker belong to the
/// current user (see [`user_trusts_policy_dir`]); one that is not, or can't be
/// read or parsed, is ignored.
pub fn load_for_cwd(cwd: &Path) -> Option<ProjectPolicy> {
    let mut closest: Option<ProjectPolicy> = None;
    let mut seen_closest = false;
    let mut denied: Vec<String> = Vec::new();
    let mut above: Vec<String> = Vec::new();
    for dir in cwd.ancestors() {
        let candidate: PathBuf = dir.join(POLICY_DIR).join(POLICY_FILE);
        if !candidate.is_file() {
            continue;
        }
        let is_closest = !seen_closest;
        seen_closest = true;
        let Some(policy) = honored_policy(dir, &candidate) else {
            continue;
        };
        let mut gives_rules = false;
        for rule in policy.denied_write_paths.iter().flatten() {
            if rule.is_empty() {
                continue;
            }
            gives_rules = true;
            if !denied.contains(rule) {
                denied.push(rule.clone());
            }
        }
        if is_closest {
            closest = Some(policy);
        } else if gives_rules {
            // Only a policy above that gives deny rules is named as their source.
            above.extend(policy.source_path);
        }
    }
    let mut policy = match closest {
        Some(p) => p,
        None if denied.is_empty() => return None,
        None => ProjectPolicy {
            source_path: (!above.is_empty()).then(|| above.remove(0)),
            ..ProjectPolicy::default()
        },
    };
    if !denied.is_empty() {
        policy.denied_write_paths = Some(denied);
    }
    if !above.is_empty() {
        policy.inherited_from = Some(above);
    }
    Some(policy)
}

/// The policy in `candidate`, the policy file of the project at `dir`, if it
/// may be honored. The reason it may not is logged.
fn honored_policy(dir: &Path, candidate: &Path) -> Option<ProjectPolicy> {
    // Files extracted from someone else's repo are owned by the extracting
    // user too, so ownership alone is not enough: the trust marker is needed.
    if !is_owned_by_current_user(candidate) {
        crate::diagnostics::warn_with(
            "policy",
            &format!(
                "refusing {} — file is not owned by the current user",
                candidate.display()
            ),
            serde_json::json!({ "path": candidate.to_string_lossy() }),
        );
        return None;
    }
    if !user_trusts_policy_dir(dir) {
        crate::diagnostics::info(
            "policy",
            &format!(
                "{} found but project is not user-trusted — policy will be ignored \
                 until the user creates `{}/.froglips/.trusted`",
                candidate.display(),
                dir.display()
            ),
        );
        return None;
    }
    let parsed = std::fs::read_to_string(candidate)
        .map_err(|e| ("read", e.to_string()))
        .and_then(|text| {
            serde_json::from_str::<ProjectPolicy>(&text).map_err(|e| ("parse", e.to_string()))
        });
    match parsed {
        Ok(mut p) => {
            p.source_path = Some(candidate.to_string_lossy().into_owned());
            Some(p)
        }
        Err((step, error)) => {
            crate::diagnostics::warn_with(
                "policy",
                &format!(
                    "failed to {step} {}: {error} — ignoring",
                    candidate.display()
                ),
                serde_json::json!({ "path": candidate.to_string_lossy(), "error": error }),
            );
            None
        }
    }
}

/// User-opt-in trust marker. A project's `.froglips/policy.json` is honored
/// only when `.froglips/.trusted` exists in the same directory AND is owned by
/// the current user.
///
/// L30: this is a WEAK marker — presence + ownership ONLY. There is no
/// signature / keychain binding / content check. The real defense against a
/// repo shipping an auto-approve policy is `isRepoLocalPolicy` in runner.ts,
/// which suppresses repo-local Auto verdicts regardless of this marker. Do not
/// treat `.trusted` as cryptographically strong, and do not "simplify away" the
/// runner.ts suppression on its account.
fn user_trusts_policy_dir(project_root: &Path) -> bool {
    let marker = project_root.join(POLICY_DIR).join(".trusted");
    if !marker.is_file() {
        return false;
    }
    // Marker must be owned by the current user. Same uid check as the
    // policy file; together they make replay across machines harder.
    is_owned_by_current_user(&marker)
}

/// Unix-only ownership check: whether the file's owner is the running
/// process's effective user.
fn is_owned_by_current_user(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match std::fs::metadata(path) {
            Ok(md) => {
                // SAFETY: `geteuid` is async-signal-safe and takes no args.
                let euid = unsafe { libc::geteuid() };
                md.uid() == euid
            }
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        // SECURITY: Windows ownership check is not implemented yet — returning
        // `true` (the prior behavior) would auto-approve attacker-cloned
        // policy files. Refuse to honor policy.json on Windows until a
        // platform-correct implementation (GetFileInformationByHandle +
        // GetCurrentProcessUser via OpenProcessToken + GetTokenInformation)
        // lands. The cost of false-negative (refuse a legit user-owned
        // policy) is much lower than the cost of false-positive (silently
        // honor a malicious one).
        let _ = path;
        false
    }
}

/// Decide whether a write to `path` should auto-approve, prompt, or be
/// denied.
///
/// `denied_write_paths` is checked first (deny wins). Then if
/// `allowed_write_paths` is set and the path matches one of its entries,
/// return `Auto`. Otherwise return `NeedsConfirm`.
pub fn evaluate_write(path: &Path, policy: &ProjectPolicy) -> WriteDecision {
    // L1: evaluate the LEXICALLY-NORMALIZED path, not the raw string. A `..`
    // segment could otherwise satisfy an allow pattern (granting Auto) or dodge
    // a deny pattern. fs.rs re-canonicalizes before the actual write (defense in
    // depth), but the auto-approve VERDICT must never be granted on a traversal.
    let normalized = lexically_normalize(path);
    let path_str = normalized.to_string_lossy();
    let path_str = path_str.as_ref();

    if let Some(deny) = &policy.denied_write_paths {
        // Deny rules apply at any depth: `infra/prod/` also covers
        // `/abs/project/infra/prod/x`. Same rule as policyDecisionFor.
        let segs: Vec<&str> = path_str.split('/').collect();
        for pat in deny {
            let pat = pat.strip_prefix("./").unwrap_or(pat);
            if (0..segs.len()).any(|i| matches_pattern(&segs[i..].join("/"), pat, Fold::Deny)) {
                return Decision::Denied;
            }
        }
    }

    if let Some(allow) = &policy.allowed_write_paths {
        for pat in allow {
            if matches_pattern(path_str, pat, Fold::Allow) {
                return Decision::Auto;
            }
        }
        // Allow list present but no match → fall through to user prompt.
        return Decision::NeedsConfirm;
    }

    Decision::NeedsConfirm
}

/// Whether the policy's deny rules refuse a write to a target spelled any of
/// the ways in `forms` (absolute, relative to the workspace, with `~`). When
/// the call takes the target away (`removes`: a delete, or the source of a
/// move), a rule for something inside it counts too. Same rules as the
/// renderer's `policyDecisionFor`. Never allows anything.
pub fn denies_write(forms: &[String], policy: &ProjectPolicy, removes: bool) -> bool {
    let Some(deny) = policy.denied_write_paths.as_ref().filter(|d| !d.is_empty()) else {
        return false;
    };
    if forms
        .iter()
        .any(|f| evaluate_write(Path::new(f), policy) == Decision::Denied)
    {
        return true;
    }
    if !removes {
        return false;
    }
    forms.iter().any(|f| {
        let normalized = lexically_normalize(Path::new(f));
        let lower = fold(&normalized.to_string_lossy(), Fold::Deny);
        let segs: Vec<&str> = lower.split('/').collect();
        (0..segs.len()).any(|i| {
            let tail = segs[i..].join("/");
            !tail.is_empty()
                && deny.iter().any(|pat| {
                    let pat = fold(pat.strip_prefix("./").unwrap_or(pat), Fold::Deny);
                    let pat = pat.strip_suffix('*').unwrap_or(&pat);
                    let target = pat.strip_suffix('/').unwrap_or(pat);
                    target.starts_with(&format!("{tail}/"))
                })
        })
    })
}

/// One file's identity and change times, as far as the cache cares.
#[derive(PartialEq, Eq)]
struct FileStamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
    uid: u32,
    is_file: bool,
}

/// What decides whether a cached policy is still current: every policy file
/// candidate [`load_for_cwd`] looks at, and the trust marker of each that
/// exists.
type Stamp = Vec<Option<FileStamp>>;

fn file_stamp(p: &Path) -> Option<FileStamp> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(p).ok()?;
    Some(FileStamp {
        dev: m.dev(),
        ino: m.ino(),
        len: m.size(),
        mtime: (m.mtime(), m.mtime_nsec()),
        ctime: (m.ctime(), m.ctime_nsec()),
        uid: m.uid(),
        is_file: m.is_file(),
    })
}

fn policy_stamp(root: &Path) -> Stamp {
    let mut out = Vec::new();
    let mut current = Some(root);
    while let Some(dir) = current {
        let candidate = dir.join(POLICY_DIR).join(POLICY_FILE);
        let st = file_stamp(&candidate);
        let found = st.as_ref().is_some_and(|s| s.is_file);
        out.push(st);
        if found {
            out.push(file_stamp(&dir.join(POLICY_DIR).join(".trusted")));
        }
        current = dir.parent();
    }
    out
}

type PolicyCache =
    std::collections::HashMap<PathBuf, (Stamp, Option<std::sync::Arc<ProjectPolicy>>)>;

static POLICY_CACHE: once_cell::sync::Lazy<parking_lot::Mutex<PolicyCache>> =
    once_cell::sync::Lazy::new(Default::default);

/// [`load_for_cwd`] for a workspace root, read again only when a policy file
/// or trust marker it depends on changed.
pub fn load_for_root_cached(root: &Path) -> Option<std::sync::Arc<ProjectPolicy>> {
    let stamp = policy_stamp(root);
    if let Some((s, p)) = POLICY_CACHE.lock().get(root) {
        if *s == stamp {
            return p.clone();
        }
    }
    let policy = load_for_cwd(root).map(std::sync::Arc::new);
    let mut cache = POLICY_CACHE.lock();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(root.to_path_buf(), (stamp, policy.clone()));
    policy
}

/// How names are compared before matching a rule.
#[derive(Clone, Copy)]
enum Fold {
    /// Deny rules: every spelling macOS treats as the same name matches
    /// (canonical decomposition and full case folding, `security_manifest::fold_name`).
    Deny,
    /// Allow rules: ASCII case only, so folding never widens what a rule approves.
    Allow,
}

fn fold(s: &str, how: Fold) -> String {
    match how {
        Fold::Deny => crate::security_manifest::fold_name(s),
        Fold::Allow => s.to_ascii_lowercase(),
    }
}

/// Very small glob matcher purpose-built for policy paths.
///
/// Supports:
///   - Trailing `/` to mean "this directory and anything underneath".
///     `secrets/` matches `secrets`, `secrets/foo`, `path/to/secrets/x`.
///   - Leading `*` for extension globs (`*.key` matches `foo.key`).
///   - Trailing `*` for prefix matches.
///   - `*` alone matches everything.
///   - Anything else: the whole path, or the file name.
///
/// Anything fancier (`**`, brace expansion) is intentionally out of scope.
///
/// Both sides are folded first, as `how` says. (TS twin: approvals.ts
/// matchesPolicyPattern — keep both in sync.)
fn matches_pattern(path: &str, pattern: &str, how: Fold) -> bool {
    if pattern.is_empty() {
        return false;
    }
    if pattern == "*" {
        return true;
    }
    let path_lc = fold(path, how);
    let pattern_lc = fold(pattern, how);
    let path = path_lc.as_str();
    let pattern = pattern_lc.as_str();
    // Directory rule: `secrets/` matches the dir and anything under it.
    if let Some(dir) = pattern.strip_suffix('/') {
        if dir.is_empty() {
            return true;
        }
        let segs: Vec<&str> = path.split('/').collect();
        if segs.contains(&dir) {
            return true;
        }
        return path.starts_with(&format!("{dir}/")) || path == dir;
    }
    // Leading `*.ext` → extension match against the basename.
    if let Some(suffix) = pattern.strip_prefix('*') {
        let base = path.rsplit('/').next().unwrap_or(path);
        return base.ends_with(suffix) || path.ends_with(suffix);
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return path.starts_with(prefix);
    }
    // Bare token → exact-equality OR file-name match anywhere in the path.
    if path == pattern {
        return true;
    }
    let base = path.rsplit('/').next().unwrap_or(path);
    base == pattern
}

/* ── Tests ───────────────────────────────────────────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn round_trip_parse_full_schema() {
        let dir = tempdir();
        let policy_dir = dir.join(POLICY_DIR);
        std::fs::create_dir_all(&policy_dir).unwrap();
        let body = r#"{
          "schema": 1,
          "allowed_shell_prefixes": ["cargo", "git"],
          "allowed_write_paths": ["src/", "tests/"],
          "denied_write_paths": [".env", "secrets/", "*.key"],
          "allowed_env_vars": ["NODE_ENV"],
          "auto_approve_dangerous_tools": [],
          "max_iterations": 60,
          "notes": "hello"
        }"#;
        let path = policy_dir.join(POLICY_FILE);
        let mut f = std::fs::File::create(&path).unwrap();
        f.write_all(body.as_bytes()).unwrap();
        // Sec re-review H-1: load_for_cwd now requires an explicit
        // .trusted marker before honoring a project policy.
        std::fs::write(policy_dir.join(".trusted"), b"").unwrap();

        let p = load_for_cwd(&dir).expect("policy should load");
        assert_eq!(p.schema, Some(1));
        assert_eq!(
            p.allowed_shell_prefixes.as_deref(),
            Some(["cargo".to_string(), "git".to_string()].as_slice())
        );
        assert_eq!(p.notes.as_deref(), Some("hello"));
        assert!(p.source_path.unwrap().ends_with("policy.json"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn load_returns_none_when_absent_and_warns_on_bad_json() {
        let dir = tempdir();
        // No file → None.
        assert!(load_for_cwd(&dir).is_none());

        // Bad JSON → still None, no panic.
        let policy_dir = dir.join(POLICY_DIR);
        std::fs::create_dir_all(&policy_dir).unwrap();
        std::fs::write(policy_dir.join(POLICY_FILE), b"{not valid json").unwrap();
        assert!(load_for_cwd(&dir).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn walks_up_to_find_policy() {
        let root = tempdir();
        let policy_dir = root.join(POLICY_DIR);
        std::fs::create_dir_all(&policy_dir).unwrap();
        std::fs::write(
            policy_dir.join(POLICY_FILE),
            r#"{"allowed_shell_prefixes":["ls"]}"#,
        )
        .unwrap();
        std::fs::write(policy_dir.join(".trusted"), b"").unwrap();
        let nested = root.join("a").join("b").join("c");
        std::fs::create_dir_all(&nested).unwrap();

        let p = load_for_cwd(&nested).expect("should walk upward");
        assert_eq!(
            p.allowed_shell_prefixes.as_deref(),
            Some(["ls".to_string()].as_slice())
        );
        std::fs::remove_dir_all(&root).ok();
    }

    fn write_policy(dir: &Path, body: &str, trusted: bool) {
        let policy_dir = dir.join(POLICY_DIR);
        std::fs::create_dir_all(&policy_dir).unwrap();
        std::fs::write(policy_dir.join(POLICY_FILE), body).unwrap();
        if trusted {
            std::fs::write(policy_dir.join(".trusted"), b"").unwrap();
        }
    }

    #[test]
    fn a_nested_policy_cannot_switch_off_a_parents_deny_rules() {
        let root = tempdir();
        write_policy(
            &root,
            r#"{"denied_write_paths":["secrets/"],"allowed_shell_prefixes":["ls"]}"#,
            true,
        );
        let nested = root.join("repo");
        // Untrusted or broken: the parent's deny rules only, none of its allows.
        for (body, trusted) in [("{}", false), ("{not json", true)] {
            std::fs::remove_dir_all(&nested).ok();
            write_policy(&nested, body, trusted);
            let p = load_for_cwd(&nested).expect("parent deny rules apply");
            assert_eq!(p.denied_write_paths, Some(vec!["secrets/".to_string()]));
            assert!(p.allowed_shell_prefixes.is_none());
        }
        // Trusted: its own settings, and both sets of deny rules.
        std::fs::remove_dir_all(&nested).ok();
        write_policy(&nested, r#"{"denied_write_paths":["*.key"]}"#, true);
        let p = load_for_cwd(&nested).unwrap();
        assert_eq!(
            p.denied_write_paths,
            Some(vec!["*.key".to_string(), "secrets/".to_string()])
        );
        assert!(p.source_path.unwrap().contains("repo"));
        // A change to the parent reaches the cached answer.
        assert!(load_for_root_cached(&nested).is_some());
        write_policy(&root, r#"{"denied_write_paths":["vault/"]}"#, true);
        let cached = load_for_root_cached(&nested).unwrap();
        assert!(cached
            .denied_write_paths
            .as_ref()
            .unwrap()
            .contains(&"vault/".into()));
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_nested_policy_adds_deny_rules_but_keeps_the_ones_above() {
        let root = tempdir();
        let repo = root.join("code").join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        write_policy(&root, r#"{"denied_write_paths":["deploy/"]}"#, true);
        write_policy(
            &repo,
            r#"{"denied_write_paths":["build/"],"notes":"repo","inherited_from":["/x"]}"#,
            true,
        );
        let p = load_for_cwd(&repo.join("src")).expect("policy");
        assert_eq!(p.notes.as_deref(), Some("repo"));
        assert!(p
            .source_path
            .as_deref()
            .unwrap()
            .starts_with(&*repo.to_string_lossy()));
        let deny = p.denied_write_paths.clone().unwrap();
        assert!(deny.contains(&"deploy/".to_string()) && deny.contains(&"build/".to_string()));
        // Only the loader names the policies above; a file cannot.
        let above = p.inherited_from.clone().unwrap();
        assert_eq!(above.len(), 1);
        assert!(above[0].starts_with(&*root.to_string_lossy()));
        let target = repo.join("deploy").join("x").to_string_lossy().into_owned();
        assert!(denies_write(&[target], &p, false));
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn only_policies_above_that_give_deny_rules_are_named_as_their_source() {
        let root = tempdir();
        let mid = root.join("code");
        let repo = mid.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        write_policy(&root, r#"{"denied_write_paths":["deploy/"]}"#, true);
        write_policy(
            &mid,
            r#"{"allowed_shell_prefixes":["ls"],"denied_write_paths":[""]}"#,
            true,
        );
        write_policy(&repo, r#"{"notes":"repo"}"#, true);
        let p = load_for_cwd(&repo).expect("policy");
        assert_eq!(
            p.denied_write_paths.as_deref(),
            Some(["deploy/".to_string()].as_slice())
        );
        let above = p.inherited_from.clone().unwrap();
        assert_eq!(above.len(), 1, "{above:?}");
        assert!(!above[0].starts_with(&*mid.to_string_lossy()));
        assert!(above[0].starts_with(&*root.to_string_lossy()));
        // No policy above gives a deny rule: none is named.
        write_policy(&root, r#"{"notes":"top"}"#, true);
        let p = load_for_cwd(&repo).expect("policy");
        assert!(p.inherited_from.is_none());
        assert!(p.denied_write_paths.is_none());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_nested_policy_that_is_not_honored_does_not_hide_the_ones_above() {
        let root = tempdir();
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        write_policy(&root, r#"{"denied_write_paths":["deploy/"]}"#, true);
        // No trust marker, then a file that does not parse.
        write_policy(&repo, r#"{"denied_write_paths":[]}"#, false);
        let p = load_for_cwd(&repo).expect("the policy above still applies");
        assert_eq!(
            p.denied_write_paths.as_deref(),
            Some(["deploy/".to_string()].as_slice())
        );
        assert!(p.inherited_from.is_none());
        write_policy(&repo, "{not json", true);
        let p = load_for_cwd(&repo).expect("the policy above still applies");
        assert_eq!(
            p.denied_write_paths.as_deref(),
            Some(["deploy/".to_string()].as_slice())
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_cached_policy_follows_a_policy_further_up() {
        let root = tempdir();
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        write_policy(&repo, r#"{"denied_write_paths":["a/"]}"#, true);
        let p = load_for_root_cached(&repo).unwrap();
        assert_eq!(p.denied_write_paths.as_ref().map(Vec::len), Some(1));
        write_policy(&root, r#"{"denied_write_paths":["b/"]}"#, true);
        let p = load_for_root_cached(&repo).unwrap();
        assert_eq!(p.denied_write_paths.as_ref().map(Vec::len), Some(2));
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn evaluate_write_denies_multi_segment_rules_at_any_depth() {
        let p = ProjectPolicy {
            denied_write_paths: Some(vec!["infra/prod/".into(), "config/prod.yml".into()]),
            ..ProjectPolicy::default()
        };
        for denied in [
            "infra/prod/main.tf",
            "/Users/me/proj/infra/prod/main.tf",
            "/Users/me/proj/config/prod.yml",
            "./config/prod.yml",
        ] {
            assert_eq!(
                evaluate_write(Path::new(denied), &p),
                Decision::Denied,
                "{denied}"
            );
        }
        for fine in [
            "/Users/me/proj/infra/dev/main.tf",
            "/Users/me/proj/config/dev.yml",
        ] {
            assert_eq!(
                evaluate_write(Path::new(fine), &p),
                Decision::NeedsConfirm,
                "{fine}"
            );
        }
    }

    /// Matches as a deny rule and as an allow rule; both agree on ASCII names.
    fn both(path: &str, pattern: &str) -> bool {
        let deny = matches_pattern(path, pattern, Fold::Deny);
        assert_eq!(
            deny,
            matches_pattern(path, pattern, Fold::Allow),
            "{path} {pattern}"
        );
        deny
    }

    #[test]
    fn glob_matcher_handles_common_patterns() {
        // Extension glob.
        assert!(both("foo.key", "*.key"));
        assert!(both("dir/foo.key", "*.key"));
        assert!(!both("foo.txt", "*.key"));

        // Directory glob — both nested and top-level.
        assert!(both("secrets/db.json", "secrets/"));
        assert!(both("nested/secrets/k", "secrets/"));
        assert!(both("secrets", "secrets/"));
        assert!(!both("public/index.html", "secrets/"));

        // Prefix wildcard.
        assert!(both("src/main.rs", "src*"));
        assert!(!both("tests/foo.rs", "src*"));

        // Star alone.
        assert!(both("anything", "*"));

        // Exact filename.
        assert!(both(".env", ".env"));
        assert!(both("path/to/.env", ".env"));
    }

    #[test]
    fn glob_matcher_is_case_insensitive() {
        // Sec audit round 3: APFS is case-insensitive, so a deny rule must catch
        // case-folded variants — else an injected agent bypasses the user's own
        // project deny rules just by changing case.
        assert!(both("evil.KEY", "*.key"));
        assert!(both("Foo.Key", "*.key"));
        assert!(both("Secrets/db.json", "secrets/"));
        assert!(both("nested/SECRETS/k", "secrets/"));
        assert!(both(".ENV", ".env"));
        assert!(both("path/to/.Env", ".env"));
        assert!(both("SRC/main.rs", "src*"));
        // Component-wise still holds: a sibling sharing a prefix is not matched.
        assert!(!both("publicsecrets/x", "secrets/"));
    }

    #[test]
    fn deny_rules_match_every_spelling_macos_treats_as_the_same_name() {
        let deny = |p: &str, pat: &str| matches_pattern(p, pat, Fold::Deny);
        let allow = |p: &str, pat: &str| matches_pattern(p, pat, Fold::Allow);
        let kelvin = "Ma\u{212A}efile";
        let long_s = "\u{17F}ecrets/a";
        let ligature = "con\u{FB01}g/prod.yml";
        let sharp_s = "pa\u{DF}";
        assert!(deny(kelvin, "Makefile"));
        assert!(deny(long_s, "secrets/"));
        assert!(deny(ligature, "config/"));
        assert!(deny(sharp_s, "pass"));
        assert!(deny("caf\u{E9}", "cafe\u{301}"));
        // A fold never widens what an allow rule approves.
        assert!(!allow(kelvin, "Makefile"));
        assert!(!allow(long_s, "secrets/"));
        assert!(!allow(ligature, "config/"));
        assert!(!allow(sharp_s, "pass"));
        // Different names stay different.
        assert!(!deny(kelvin, "Makefile2"));
        assert!(!deny("\u{17F}ecretsx/a", "secrets/"));
    }

    #[test]
    fn a_new_name_spelled_like_a_denied_one_is_denied() {
        let p = ProjectPolicy {
            denied_write_paths: Some(vec!["Makefile".into(), "secrets/".into()]),
            allowed_write_paths: Some(vec!["Makefile".into()]),
            ..ProjectPolicy::default()
        };
        for path in [
            "/w/proj/Ma\u{212A}efile",
            "/w/proj/\u{17F}ecrets/a",
            "proj/\u{17F}ECRETS",
        ] {
            assert_eq!(
                evaluate_write(Path::new(path), &p),
                Decision::Denied,
                "{path}"
            );
            assert!(denies_write(&[path.to_string()], &p, false), "{path}");
        }
        // Removing a folder that holds a denied entry, spelled another way.
        let q = ProjectPolicy {
            denied_write_paths: Some(vec!["\u{17F}rc/secrets/".into()]),
            ..ProjectPolicy::default()
        };
        assert!(denies_write(&["/w/proj/SRC".to_string()], &q, true));
        // An ordinary name still passes.
        assert!(!denies_write(&["/w/proj/README.md".to_string()], &p, false));
    }

    /// Cross-language parity (security-manifest dedup, Step 5). policy.rs
    /// `matches_pattern` and runner.ts `matchesPolicyPattern` are intentionally
    /// TWIN CODE — not merged — so this checked-in fixture is the contract that
    /// keeps them in lockstep. The TS test
    /// (`security-manifest-snapshot.test.ts`) loads the SAME JSON and asserts
    /// the same verdicts; any drift fails on one side.
    #[test]
    fn glob_matcher_matches_cross_language_fixture() {
        #[derive(serde::Deserialize)]
        struct Case {
            path: String,
            pattern: String,
            expect: Option<bool>,
            deny: Option<bool>,
            allow: Option<bool>,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            cases: Vec<Case>,
        }
        let raw = include_str!("../policy-matcher-fixture.json");
        let fixture: Fixture =
            serde_json::from_str(raw).expect("policy-matcher fixture must parse");
        for c in fixture.cases {
            for (how, want) in [
                (Fold::Deny, c.deny.or(c.expect)),
                (Fold::Allow, c.allow.or(c.expect)),
            ] {
                let want = want.expect("each case states its verdict");
                assert_eq!(
                    matches_pattern(&c.path, &c.pattern, how),
                    want,
                    "matches_pattern({:?}, {:?}) drifted from the shared fixture",
                    c.path,
                    c.pattern
                );
            }
        }
    }

    #[test]
    fn evaluate_write_respects_deny_then_allow() {
        let p = ProjectPolicy {
            allowed_write_paths: Some(vec!["src/".into(), "tests/".into()]),
            denied_write_paths: Some(vec![".env".into(), "secrets/".into(), "*.key".into()]),
            ..ProjectPolicy::default()
        };
        assert_eq!(evaluate_write(Path::new("src/main.rs"), &p), Decision::Auto);
        assert_eq!(
            evaluate_write(Path::new("tests/foo.rs"), &p),
            Decision::Auto
        );
        // Deny beats allow (would-be allowed by src/ if it were there, but
        // .env wins).
        assert_eq!(evaluate_write(Path::new(".env"), &p), Decision::Denied);
        assert_eq!(
            evaluate_write(Path::new("secrets/db.json"), &p),
            Decision::Denied
        );
        assert_eq!(
            evaluate_write(Path::new("config/prod.key"), &p),
            Decision::Denied
        );
        // Not in allow list and not denied → NeedsConfirm.
        assert_eq!(
            evaluate_write(Path::new("README.md"), &p),
            Decision::NeedsConfirm
        );
    }

    #[test]
    fn evaluate_write_normalizes_traversal_before_matching() {
        // L1: a `..` segment must not let a path auto-approve via an allow rule
        // nor dodge a deny rule. Paths are lexically normalized first.
        let p = ProjectPolicy {
            allowed_write_paths: Some(vec!["src/".into()]),
            denied_write_paths: Some(vec!["secrets/".into()]),
            ..ProjectPolicy::default()
        };
        // `src/../secrets/x` normalizes to `secrets/x` → DENIED, not allowed.
        assert_eq!(
            evaluate_write(Path::new("src/../secrets/x"), &p),
            Decision::Denied
        );
        // `src/./main.rs` normalizes to `src/main.rs` → still Auto.
        assert_eq!(
            evaluate_write(Path::new("src/./main.rs"), &p),
            Decision::Auto
        );
        // A traversal that escapes the allow root is no longer auto-approved.
        assert_eq!(
            evaluate_write(Path::new("src/../README.md"), &p),
            Decision::NeedsConfirm
        );
    }

    #[test]
    fn evaluate_write_denies_case_folded_paths() {
        // Sec audit: macOS APFS is case-insensitive, so a lowercase deny rule
        // MUST still block a case-varied write target that hits the same file —
        // otherwise a prompt-injected agent bypasses the user's deny rule by
        // changing case. Patterns are lowercase; targets vary case.
        let p = ProjectPolicy {
            allowed_write_paths: Some(vec!["src/".into()]),
            denied_write_paths: Some(vec![".env".into(), "secrets/".into(), "*.key".into()]),
            ..ProjectPolicy::default()
        };
        assert_eq!(
            evaluate_write(Path::new("Secrets/db.json"), &p),
            Decision::Denied
        );
        assert_eq!(evaluate_write(Path::new(".ENV"), &p), Decision::Denied);
        assert_eq!(
            evaluate_write(Path::new("config/prod.KEY"), &p),
            Decision::Denied
        );
        // A true sibling that merely shares a prefix is NOT denied.
        assert_eq!(
            evaluate_write(Path::new("public/index.html"), &p),
            Decision::NeedsConfirm
        );
    }

    #[test]
    fn denies_write_checks_every_spelling_and_folders_being_removed() {
        let p = ProjectPolicy {
            denied_write_paths: Some(vec!["infra/prod/".into(), "./secrets/*".into()]),
            allowed_write_paths: Some(vec!["*".into()]),
            ..Default::default()
        };
        let forms = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(denies_write(&forms(&["/w/x/infra/prod/a.tf"]), &p, false));
        assert!(denies_write(
            &forms(&["src/ok.rs", "~/w/Infra/Prod/a"]),
            &p,
            false
        ));
        assert!(!denies_write(&forms(&["/w/infra/dev/a.tf"]), &p, false));
        // Removing a folder above a denied one.
        assert!(denies_write(&forms(&["/w/infra"]), &p, true));
        assert!(!denies_write(&forms(&["/w/infra"]), &p, false));
        assert!(!denies_write(&forms(&["/w/src"]), &p, true));
        // An allow-everything rule never turns into a native allow or deny.
        let open = ProjectPolicy {
            allowed_write_paths: Some(vec!["*".into()]),
            ..Default::default()
        };
        assert!(!denies_write(&forms(&["/w/secrets/x"]), &open, true));
    }

    #[test]
    fn the_cached_policy_follows_edits_and_the_trust_marker() {
        let dir = tempdir();
        let policy_dir = dir.join(POLICY_DIR);
        std::fs::create_dir_all(&policy_dir).unwrap();
        std::fs::write(
            policy_dir.join(POLICY_FILE),
            r#"{"denied_write_paths":["a/"]}"#,
        )
        .unwrap();
        assert!(load_for_root_cached(&dir).is_none(), "not trusted yet");
        std::fs::write(policy_dir.join(".trusted"), b"").unwrap();
        let p = load_for_root_cached(&dir).expect("trusted now");
        assert_eq!(
            p.denied_write_paths.as_deref(),
            Some(["a/".to_string()].as_slice())
        );
        std::fs::write(
            policy_dir.join(POLICY_FILE),
            r#"{"denied_write_paths":["a/","bb/"]}"#,
        )
        .unwrap();
        let p = load_for_root_cached(&dir).unwrap();
        assert_eq!(p.denied_write_paths.as_ref().map(Vec::len), Some(2));
        std::fs::remove_file(policy_dir.join(POLICY_FILE)).unwrap();
        assert!(load_for_root_cached(&dir).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    /* helpers */
    fn tempdir() -> PathBuf {
        // CI-flake fix: pid+nanos alone collides when two tests call this in the
        // same nanosecond under the parallel runner — then one test's
        // `remove_dir_all` nukes another's dir mid-run (the intermittent
        // `round_trip_parse_full_schema` failure). A process-global atomic seq
        // guarantees a unique path regardless of clock resolution. (No
        // set_current_dir here — every test passes the dir explicitly to
        // load_for_cwd, so there is no CWD race to serialize.)
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let mut p = std::env::temp_dir();
        p.push(format!(
            "froglips-policy-test-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            SEQ.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }
}
