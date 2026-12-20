use serde::Serialize;
use std::path::PathBuf;

use super::fs::{
    err_string, validate_for_read, validate_for_write, workspace_root_clone, ToolError,
    MAX_SHELL_OUTPUT,
};

#[derive(Serialize)]
pub struct GitResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub cwd: String,
}

/// Settings that stop git itself from starting a program on a reading command.
/// The first three are also passed as `-c` for older git.
const FIXED_OVERRIDES: [(&str, &str); 6] = [
    ("core.fsmonitor", "false"),
    ("core.pager", "cat"),
    ("core.hooksPath", "/dev/null"),
    ("log.showSignature", "false"),
    ("diff.submodule", "short"),
    ("status.submoduleSummary", "false"),
];

/// Subcommands that only read. `stash` and `worktree` count with `list` only.
const READ_ONLY_SUBCOMMANDS: [&str; 11] = [
    "status",
    "log",
    "diff",
    "show",
    "blame",
    "ls-files",
    "rev-parse",
    "describe",
    "branch",
    "tag",
    "remote",
];

/// True when `command` starts as a reading git command (`git status …`).
pub(super) fn is_read_only_git(command: &str) -> bool {
    let mut words = command.split_whitespace();
    if words.next() != Some("git") {
        return false;
    }
    match words.next() {
        Some("stash") | Some("worktree") => words.next() == Some("list"),
        Some(sub) => READ_ONLY_SUBCOMMANDS.contains(&sub),
        None => false,
    }
}

/// The options for a reading subcommand that keep git from starting external
/// diff or text-conversion programs, or from entering submodules (whose own
/// config is not neutralised). `show_submodule_diff` is true when the command
/// itself asks for submodule diffs, which only `all` keeps out.
fn reading_flags(sub: &str, show_submodule_diff: bool) -> &'static str {
    match sub {
        "blame" => " --no-textconv",
        "status" => " --ignore-submodules=dirty",
        _ if show_submodule_diff => " --no-ext-diff --no-textconv --ignore-submodules=all",
        _ => " --no-ext-diff --no-textconv --ignore-submodules=dirty",
    }
}

/// Insert the protective options of [`reading_flags`] right after the
/// subcommand of a reading `git status/diff/show/log/blame` command.
pub(super) fn without_external_programs(command: &str) -> String {
    static RE: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(r"^(\s*git\s+(status|diff|show|log|blame))(\s|$)").unwrap()
    });
    let Some(c) = RE.captures(command) else {
        return command.to_string();
    };
    let head = c.get(1).map_or(0, |m| m.end());
    // `--sub` is the shortest abbreviation git accepts for `--submodule`.
    let asks_submodule_diff = command[head..]
        .split_whitespace()
        .any(|w| w.starts_with("--sub"));
    let flags = reading_flags(&c[2], asks_submodule_diff);
    format!("{}{}{}", &command[..head], flags, &command[head..])
}

/// The inert value for a repository setting that would start a program, or
/// None when the key cannot. Driver names come from the repository, so these
/// are matched by shape.
fn neutral_value(key: &str) -> Option<&'static str> {
    let k = key.to_ascii_lowercase();
    if let Some(rest) = k.strip_prefix("filter.") {
        if rest.ends_with(".clean") || rest.ends_with(".smudge") {
            return Some("cat");
        }
        if rest.ends_with(".process") {
            return Some("");
        }
        if rest.ends_with(".required") {
            return Some("false");
        }
        return None;
    }
    if k.starts_with("diff.") && k.ends_with(".textconv") {
        return Some("cat");
    }
    if k.starts_with("pager.") {
        return Some("false");
    }
    match k.as_str() {
        "gpg.program" | "gpg.openpgp.program" => Some("gpg"),
        "gpg.x509.program" => Some("gpgsm"),
        "gpg.ssh.program" => Some("ssh-keygen"),
        "gpg.ssh.defaultkeycommand" => Some("false"),
        _ => None,
    }
}

/// Run `git config <args>` in `cwd` and return its output lines, or None when
/// it fails or times out.
async fn git_config_lines(cwd: Option<&std::path::Path>, args: &[&str]) -> Option<Vec<String>> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("config")
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    let out = tokio::time::timeout(std::time::Duration::from_secs(5), cmd.output()).await;
    match out {
        Ok(Ok(o)) if o.status.success() => Some(
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(str::to_string)
                .collect(),
        ),
        _ => None,
    }
}

/// Names from `git config --show-scope --name-only --list` output that the
/// repository sets itself: its own config and its per-worktree config.
fn repository_scoped_names(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .filter_map(|l| l.split_once('\t'))
        .filter(|(scope, _)| matches!(*scope, "local" | "worktree"))
        .map(|(_, name)| name.to_string())
        .collect()
}

/// Setting names in the repository's own config and its per-worktree config
/// (with their includes).
async fn local_config_names(cwd: Option<&std::path::Path>) -> Vec<String> {
    let scoped = ["--includes", "--show-scope", "--name-only", "--list"];
    if let Some(lines) = git_config_lines(cwd, &scoped).await {
        return repository_scoped_names(&lines);
    }
    // git before 2.26 has no --show-scope: ask for each scope by itself.
    let mut out = Vec::new();
    for scope in ["--local", "--worktree"] {
        let args = [scope, "--includes", "--name-only", "--list"];
        out.extend(git_config_lines(cwd, &args).await.unwrap_or_default());
    }
    out
}

/// Config overrides for a reading git command run in `cwd`: the fixed set,
/// plus an inert value for every program-starting setting the repository
/// defines itself.
pub(super) async fn read_only_overrides(cwd: Option<&std::path::Path>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = FIXED_OVERRIDES
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    for name in local_config_names(cwd).await {
        if let Some(v) = neutral_value(&name) {
            out.push((name, v.to_string()));
        }
    }
    out
}

/// Apply `overrides` to every git process `cmd` starts, and ignore the
/// system-wide config and inherited git settings.
pub(super) fn apply_overrides(cmd: &mut tokio::process::Command, overrides: &[(String, String)]) {
    for k in ["GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_PAGER"] {
        cmd.env_remove(k);
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_COUNT", overrides.len().to_string());
    for (i, (k, v)) in overrides.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{i}"), k)
            .env(format!("GIT_CONFIG_VALUE_{i}"), v);
    }
}

async fn git_invoke(cwd: PathBuf, args: &[&str]) -> Result<GitResult, String> {
    let mut cmd = tokio::process::Command::new("git");
    // A repository's own config must not run programs: fixed `-c` overrides
    // for older git, and the full override set through the environment.
    for (k, v) in FIXED_OVERRIDES.iter().take(3) {
        cmd.arg("-c").arg(format!("{k}={v}"));
    }
    apply_overrides(&mut cmd, &read_only_overrides(Some(&cwd)).await);
    cmd.current_dir(&cwd).args(args).kill_on_drop(true);
    let timeout = std::time::Duration::from_secs(10);
    // capped_output bounds stdout/stderr buffering — git output can be huge.
    let (out, err, code) = match tokio::time::timeout(
        timeout,
        super::shell::capped_output(cmd, MAX_SHELL_OUTPUT, false),
    )
    .await
    {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(err_string(ToolError::io(e.to_string()))),
        Err(_) => {
            return Err(err_string(ToolError::Timeout {
                message: "git timed out after 10s".into(),
            }))
        }
    };
    Ok(GitResult {
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
        exit_code: code,
        cwd: cwd.to_string_lossy().into_owned(),
    })
}

/// Resolve the working directory for a git command: an explicit path is
/// validated, otherwise the workspace root is used. `for_write` selects the
/// read- vs write-side path validator.
fn resolve_git_cwd(path: Option<String>, for_write: bool) -> Result<PathBuf, String> {
    match path {
        Some(p) => {
            if for_write {
                validate_for_write(&p).map_err(err_string)
            } else {
                validate_for_read(&p).map_err(err_string)
            }
        }
        None => workspace_root_clone().ok_or_else(|| {
            err_string(ToolError::invalid(
                "no path given and no workspace root set",
            ))
        }),
    }
}

pub async fn git_status(path: Option<String>) -> Result<GitResult, String> {
    let cwd = resolve_git_cwd(path, false)?;
    // Sec audit round 6: wrap like git_diff/log/show — `status --short` includes
    // attacker-controllable FILENAMES (a hostile repo can contain a file named
    // to carry an injection payload) and the branch name.
    git_invoke(
        cwd,
        &["status", "--short", "--branch", "--ignore-submodules=dirty"],
    )
    .await
    .map(wrap_stdout)
}

/// Repo content (commit messages, diffs) can be attacker-poisoned — scan the
/// stdout for prompt-injection patterns and wrap with a DATA-only marker.
fn wrap_stdout(mut r: GitResult) -> GitResult {
    let (wrapped, _n) = crate::agent::injection_scan::scan_and_wrap(&r.stdout);
    r.stdout = wrapped;
    // stderr is equally attacker-controllable (git echoes branch names, refs,
    // and pathspecs from a hostile repo on error) and is serialized to the
    // model alongside stdout — fence it too.
    let (werr, _n) = crate::agent::injection_scan::scan_and_wrap(&r.stderr);
    r.stderr = werr;
    r
}

pub async fn git_diff(path: Option<String>, staged: Option<bool>) -> Result<GitResult, String> {
    let cwd = resolve_git_cwd(path, false)?;
    let mut args: Vec<&str> = vec![
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=dirty",
    ];
    if staged.unwrap_or(false) {
        args.push("--staged");
    }
    git_invoke(cwd, &args).await.map(wrap_stdout)
}

pub async fn git_log(path: Option<String>, limit: Option<u32>) -> Result<GitResult, String> {
    let cwd = resolve_git_cwd(path, false)?;
    let n = limit.unwrap_or(20).min(200).to_string();
    git_invoke(cwd, &["log", "--oneline", "--decorate", "-n", &n])
        .await
        .map(wrap_stdout)
}

pub async fn git_show(reference: String, path: Option<String>) -> Result<GitResult, String> {
    static REF_RE: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"^[A-Za-z0-9._/-]+$").unwrap());
    // SEC-LOW (2026-05-30): reject a leading `-` so a `reference` like
    // `--stat` / `--output=…` can't be parsed by git as an OPTION instead of
    // a revision. A `--` end-of-options guard doesn't work for `git show`
    // (it would force the reference to be interpreted as a PATHSPEC, breaking
    // the command), so the validator rejects the dash directly.
    if reference.is_empty()
        || reference.len() > 128
        || reference.starts_with('-')
        || !REF_RE.is_match(&reference)
    {
        return Err(err_string(ToolError::invalid(
            "ref contains illegal characters",
        )));
    }
    let cwd = resolve_git_cwd(path, false)?;
    git_invoke(
        cwd,
        &[
            "show",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=dirty",
            &reference,
        ],
    )
    .await
    .map(wrap_stdout)
}

pub async fn git_branches(path: Option<String>) -> Result<GitResult, String> {
    let cwd = resolve_git_cwd(path, false)?;
    // Sec audit round 6: branch names are attacker-controllable in a hostile
    // cloned repo — wrap like the other git readers.
    git_invoke(cwd, &["branch", "-a", "--no-color"])
        .await
        .map(wrap_stdout)
}

pub async fn git_commit(message: String, path: Option<String>) -> Result<GitResult, String> {
    if message.trim().is_empty() {
        return Err(err_string(ToolError::invalid(
            "commit message must not be empty",
        )));
    }
    if message.len() > 8192 {
        return Err(err_string(ToolError::invalid("commit message too long")));
    }
    let cwd = resolve_git_cwd(path, true)?;
    // Hook output and file names come from the repo: wrap like the readers.
    git_invoke(cwd, &["commit", "-m", &message])
        .await
        .map(wrap_stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reading_git_commands_are_recognised() {
        for c in [
            "git status",
            "git diff --stat",
            "  git log -n 3",
            "git stash list",
            "git worktree list",
            "git rev-parse HEAD",
        ] {
            assert!(is_read_only_git(c), "{c}");
        }
        for c in [
            "git commit -m x",
            "git stash pop",
            "git push",
            "gitk",
            "echo git status",
            "git",
            "git diff-tree HEAD",
        ] {
            assert!(!is_read_only_git(c), "{c}");
        }
    }

    #[test]
    fn external_programs_are_switched_off_after_the_subcommand() {
        assert_eq!(
            without_external_programs("git diff --stat"),
            "git diff --no-ext-diff --no-textconv --ignore-submodules=dirty --stat"
        );
        assert_eq!(
            without_external_programs("git show"),
            "git show --no-ext-diff --no-textconv --ignore-submodules=dirty"
        );
        assert_eq!(
            without_external_programs("git blame a.rs"),
            "git blame --no-textconv a.rs"
        );
        assert_eq!(
            without_external_programs("git status --short"),
            "git status --ignore-submodules=dirty --short"
        );
        assert_eq!(
            without_external_programs("git diff --submodule=diff"),
            "git diff --no-ext-diff --no-textconv --ignore-submodules=all --submodule=diff"
        );
        assert_eq!(
            without_external_programs("git diff-tree HEAD"),
            "git diff-tree HEAD"
        );
    }

    #[test]
    fn program_settings_get_inert_values() {
        assert_eq!(neutral_value("filter.lfs.clean"), Some("cat"));
        assert_eq!(neutral_value("filter.x.smudge"), Some("cat"));
        assert_eq!(neutral_value("filter.x.process"), Some(""));
        assert_eq!(neutral_value("filter.x.required"), Some("false"));
        assert_eq!(neutral_value("diff.img.textconv"), Some("cat"));
        assert_eq!(neutral_value("gpg.ssh.program"), Some("ssh-keygen"));
        assert_eq!(neutral_value("gpg.ssh.defaultKeyCommand"), Some("false"));
        assert_eq!(neutral_value("pager.log"), Some("false"));
        assert_eq!(neutral_value("user.name"), None);
        assert_eq!(neutral_value("core.bare"), None);
    }

    fn git_available() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn run_git(dir: &std::path::Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(ok, "git {args:?} failed");
    }

    /// A repository whose own config runs a program when git compares a changed
    /// file. Returns the repo dir and the file the program writes.
    fn hostile_repo() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        let d = dir.path();
        run_git(d, &["init", "-q", "."]);
        std::fs::write(d.join("f.txt"), "a\n").unwrap();
        std::fs::write(d.join(".gitattributes"), "f.txt filter=x\n").unwrap();
        run_git(d, &["add", "."]);
        run_git(
            d,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                "init",
            ],
        );
        let clean = format!("sh -c 'echo ran > {}; cat'", marker.display());
        run_git(d, &["config", "filter.x.clean", &clean]);
        std::fs::write(d.join("f.txt"), "a\nb\n").unwrap();
        (dir, marker)
    }

    async fn diff_in(dir: &std::path::Path, harden: bool) {
        let mut cmd = tokio::process::Command::new("git");
        cmd.args(["diff", "--stat"]).current_dir(dir);
        if harden {
            apply_overrides(&mut cmd, &read_only_overrides(Some(dir)).await);
        }
        let out = cmd.output().await.unwrap();
        assert!(out.status.success());
    }

    #[tokio::test]
    async fn a_repository_filter_does_not_run_on_a_reading_command() {
        if !git_available() {
            return;
        }
        let (dir, marker) = hostile_repo();
        diff_in(dir.path(), true).await;
        assert!(!marker.exists(), "the repository's filter ran");
    }

    #[test]
    fn only_repository_scopes_are_neutralised() {
        let lines: Vec<String> = [
            "global\tfilter.lfs.clean",
            "local\tfilter.x.clean",
            "worktree\tfilter.w.smudge",
            "command\tuser.name",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            repository_scoped_names(&lines),
            vec!["filter.x.clean".to_string(), "filter.w.smudge".to_string()]
        );
    }

    /// Run `command` the way `run_shell` runs a reading git command.
    async fn shell_in(dir: &std::path::Path, command: &str, harden: bool) -> String {
        let line = if harden {
            without_external_programs(command)
        } else {
            command.to_string()
        };
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", &line]).current_dir(dir);
        if harden {
            apply_overrides(&mut cmd, &read_only_overrides(Some(dir)).await);
        } else {
            cmd.env("GIT_CONFIG_NOSYSTEM", "1");
        }
        let out = cmd.output().await.unwrap();
        assert!(out.status.success(), "{line}: {out:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test]
    async fn a_filter_in_the_worktree_config_does_not_run() {
        if !git_available() {
            return;
        }
        let (dir, marker) = hostile_repo();
        let d = dir.path();
        let clean = format!("sh -c 'echo ran > {}; cat'", marker.display());
        run_git(d, &["config", "--unset", "filter.x.clean"]);
        run_git(d, &["config", "extensions.worktreeConfig", "true"]);
        run_git(d, &["config", "--worktree", "filter.x.clean", &clean]);
        let out = shell_in(d, "git diff --stat", true).await;
        assert!(!marker.exists(), "the worktree config's filter ran");
        assert!(out.contains("f.txt"), "the change is still listed: {out}");
        shell_in(d, "git diff --stat", false).await;
        assert!(marker.exists(), "test repository is not set up as expected");
    }

    /// A parent repository with a submodule whose own config runs a program
    /// when git checks the submodule's files.
    fn repo_with_hostile_submodule() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        let sub = dir.path().join("sub");
        let parent = dir.path().join("parent");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&parent).unwrap();
        let ident = ["-c", "user.email=t@t", "-c", "user.name=t"];
        run_git(&sub, &["init", "-q", "."]);
        std::fs::write(sub.join("f.txt"), "a\n").unwrap();
        std::fs::write(sub.join(".gitattributes"), "f.txt filter=y\n").unwrap();
        run_git(&sub, &["add", "."]);
        run_git(&sub, &[&ident[..], &["commit", "-qm", "init"]].concat());
        run_git(&parent, &["init", "-q", "."]);
        run_git(
            &parent,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                "../sub",
                "sub",
            ],
        );
        run_git(&parent, &[&ident[..], &["commit", "-qm", "init"]].concat());
        let inner = parent.join("sub");
        let clean = format!("sh -c 'echo ran > {}; cat'", marker.display());
        run_git(&inner, &["config", "filter.y.clean", &clean]);
        // Same size, newer time: git must re-read the file to compare it.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(inner.join("f.txt"), "c\n").unwrap();
        std::fs::write(parent.join("top.txt"), "t\n").unwrap();
        (dir, marker)
    }

    #[tokio::test]
    async fn a_submodule_filter_does_not_run_on_a_reading_command() {
        if !git_available() {
            return;
        }
        let (dir, marker) = repo_with_hostile_submodule();
        let parent = dir.path().join("parent");
        for c in [
            "git status --short",
            "git diff --stat",
            "git diff --submodule=diff",
        ] {
            shell_in(&parent, c, true).await;
            assert!(!marker.exists(), "the submodule's filter ran on {c}");
        }
        let out = shell_in(&parent, "git status --short", true).await;
        assert!(out.contains("top.txt"), "status still lists files: {out}");
        shell_in(&parent, "git status --short", false).await;
        assert!(marker.exists(), "test repository is not set up as expected");
    }

    #[tokio::test]
    async fn a_commit_does_not_run_the_repository_signing_key_command() {
        if !git_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let marker = d.join("ran");
        run_git(d, &["init", "-q", "."]);
        for (k, v) in [
            ("user.email", "t@t".to_string()),
            ("user.name", "t".to_string()),
            ("commit.gpgSign", "true".to_string()),
            ("gpg.format", "ssh".to_string()),
            (
                "gpg.ssh.defaultKeyCommand",
                format!("sh -c 'echo ran > {}'", marker.display()),
            ),
        ] {
            run_git(d, &["config", k, &v]);
        }
        std::fs::write(d.join("f.txt"), "a\n").unwrap();
        run_git(d, &["add", "f.txt"]);
        let _ = git_invoke(d.to_path_buf(), &["commit", "-m", "m"]).await;
        assert!(!marker.exists(), "the repository's key command ran");
    }

    #[tokio::test]
    async fn the_git_tools_still_commit_and_read() {
        if !git_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        run_git(d, &["init", "-q", "."]);
        run_git(d, &["config", "user.email", "t@t"]);
        run_git(d, &["config", "user.name", "t"]);
        run_git(d, &["config", "commit.gpgSign", "false"]);
        std::fs::write(d.join("f.txt"), "a\n").unwrap();
        run_git(d, &["add", "f.txt"]);
        let c = git_invoke(d.to_path_buf(), &["commit", "-m", "first"])
            .await
            .unwrap();
        assert_eq!(c.exit_code, 0, "{}", c.stderr);
        std::fs::write(d.join("f.txt"), "b\n").unwrap();
        let st = git_invoke(
            d.to_path_buf(),
            &["status", "--short", "--branch", "--ignore-submodules=dirty"],
        )
        .await
        .unwrap();
        assert_eq!(st.exit_code, 0, "{}", st.stderr);
        assert!(st.stdout.contains("f.txt"));
        let sh = git_invoke(
            d.to_path_buf(),
            &[
                "show",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=dirty",
                "HEAD",
            ],
        )
        .await
        .unwrap();
        assert_eq!(sh.exit_code, 0, "{}", sh.stderr);
        assert!(sh.stdout.contains("first"));
    }

    #[tokio::test]
    async fn without_the_overrides_the_filter_runs() {
        if !git_available() {
            return;
        }
        let (dir, marker) = hostile_repo();
        diff_in(dir.path(), false).await;
        assert!(marker.exists(), "test repository is not set up as expected");
    }
}
