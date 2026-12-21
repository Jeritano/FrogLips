//! Shared path-safety helpers for IPC commands that accept arbitrary
//! user-supplied destinations or sources. These mirror the same shape
//! constraints `agent::fs::validate_for_write` applies inside the agent
//! sandbox: absolute paths only, no `..` traversal, refuse symlinked
//! leaves, denylist credential-bearing system / per-user directories.
//!
//! Renderer-side bypasses (XSS, MCP server driving the agent loop, hostile
//! IPC) can otherwise hand `commands/data.rs` or `commands/misc.rs` paths
//! pointing into `~/.ssh`, `~/.aws`, the keychain, or other sensitive
//! locations the process has write access to. The same logic was already
//! inlined in `commands::misc::validate_diagnostics_dest`; factoring it
//! here lets `backup_database`, `export_data`, and `import_data` reuse it.

use std::path::PathBuf;

/// Validate a destination path the privileged backend is about to write to.
///
/// Returns the canonicalized resolved path. Rejects:
///   * empty / relative paths
///   * paths containing `..`
///   * symlinked leaves (so the resolved path can't escape via a swap-in)
///   * the system + per-user denylist (system dirs, keychain, ssh/aws/gpg,
///     gh config, mail/messages databases, TCC, sudo state, …)
///   * credential-style basenames (`.env*`, `credentials*`, key files, …)
///   * a new hidden name spelled with characters that read as a plain name
///   * a place in a git directory outside `.git`, or one that would make it
///     one (`agent::fs::touches_git_dir`)
pub fn validate_write_dest(dest: &str) -> Result<PathBuf, String> {
    if dest.trim().is_empty() {
        return Err("destination path must not be empty".into());
    }
    let raw = PathBuf::from(dest);
    if !raw.is_absolute() {
        return Err("destination path must be absolute".into());
    }
    if raw
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("destination path may not contain '..'".into());
    }
    let parent = raw
        .parent()
        .ok_or_else(|| "destination path has no parent".to_string())?;
    let canon_parent = std::fs::canonicalize(parent)
        .map_err(|e| format!("destination parent not accessible: {e}"))?;
    let file_name = raw
        .file_name()
        .ok_or_else(|| "destination path has no file name".to_string())?;
    let resolved = canon_parent.join(file_name);

    // Reject writes through an existing symlink leaf — would let the resolved
    // path escape to a denylisted target after the parent check passes.
    match std::fs::symlink_metadata(&resolved) {
        Ok(md) if md.file_type().is_symlink() => {
            return Err("refusing to write through a symlink".into());
        }
        Ok(_) => {
            // An existing leaf is checked under its on-disk spelling too.
            if let Ok(real) = std::fs::canonicalize(&resolved) {
                if is_denied(&real) || is_credential_basename(&real) {
                    return Err("destination path is in a protected directory".into());
                }
            }
        }
        Err(_) => {
            let lookalike = file_name
                .to_str()
                .is_some_and(crate::security_manifest::is_lookalike_hidden_name);
            if lookalike {
                return Err(
                    "destination file name uses characters that read as a different, plain name"
                        .into(),
                );
            }
        }
    }

    if is_denied(&resolved) {
        return Err("destination path is in a protected directory".into());
    }
    if is_credential_basename(&resolved) {
        return Err("destination filename is reserved".into());
    }
    if crate::agent::fs::touches_git_dir(&resolved, &[]) {
        return Err("destination path is in, or would make, a git directory".into());
    }
    Ok(resolved)
}

/// Validate a source path the privileged backend is about to read from.
///
/// Same shape constraints as `validate_write_dest`, plus an extra symlink
/// rejection on the leaf (so we can't be lured into reading from a
/// keychain / credential file through a symlinked source) and a check that
/// the file actually exists and is a regular file.
pub fn validate_read_src(src: &str) -> Result<PathBuf, String> {
    if src.trim().is_empty() {
        return Err("source path must not be empty".into());
    }
    let raw = PathBuf::from(src);
    if !raw.is_absolute() {
        return Err("source path must be absolute".into());
    }
    if raw
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("source path may not contain '..'".into());
    }
    // Sec re-review (TOCTOU, low): canonicalize the PARENT and join the leaf —
    // mirror validate_write_dest instead of symlink_metadata(&raw) THEN
    // canonicalize(&raw). The old pattern did two independent resolutions of the
    // same path: a swapped-in leaf symlink could be followed by the second
    // canonicalize() after the first stat said it wasn't a symlink. Resolving
    // the parent once and joining the verified-non-symlink basename removes that
    // second lookup; is_denied/is_credential_basename below still run on the
    // resolved target, so a symlink into a denylisted file is caught regardless.
    let parent = raw
        .parent()
        .ok_or_else(|| "source path has no parent".to_string())?;
    let canon_parent =
        std::fs::canonicalize(parent).map_err(|e| format!("source path not accessible: {e}"))?;
    let file_name = raw
        .file_name()
        .ok_or_else(|| "source path has no file name".to_string())?;
    let resolved = canon_parent.join(file_name);
    // Reject a symlink (or non-regular file) at the leaf. symlink_metadata does
    // not follow the leaf, so this is the leaf's own type, not its target's.
    let md =
        std::fs::symlink_metadata(&resolved).map_err(|e| format!("source not accessible: {e}"))?;
    if md.file_type().is_symlink() {
        return Err("refusing to read through a symlink".into());
    }
    if !md.file_type().is_file() {
        return Err("source must be a regular file".into());
    }
    // The leaf is checked under its on-disk spelling too.
    if let Ok(real) = std::fs::canonicalize(&resolved) {
        if is_denied(&real) || is_credential_basename(&real) {
            return Err("source path is in a protected directory".into());
        }
    }
    if is_denied(&resolved) {
        return Err("source path is in a protected directory".into());
    }
    if is_credential_basename(&resolved) {
        return Err("source filename is reserved".into());
    }
    Ok(resolved)
}

/// Renderer-IPC write denylist, sourced from the SINGLE security manifest
/// (`security_manifest.json`) — the SAME `write:true` rows the agent fs gate
/// (`agent::fs::is_protected_for_write` via `protected_prefixes`) enforces. This
/// removes the former "add new entries to BOTH places" hazard: there is now one
/// list, so `backup_database` / `export_data` / `import_data` can never drift
/// behind the agent gate and let a renderer-supplied dest target a LaunchAgent
/// plist, shell rc, or Froglips' own DB.
fn is_denied(resolved: &std::path::Path) -> bool {
    if dirs::home_dir().is_none() {
        // Sec re-review M-2: when $HOME is unset, the entire per-user
        // denylist disappears and any path under /Users or /home becomes
        // writable. Fail closed — refuse the IPC entirely instead of
        // leaking attack surface. P1 #34: route through diagnostics so
        // a failed-closed call surfaces in the rolling log, not stderr.
        crate::diagnostics::warn_with(
            "path_safety",
            "home_dir() unavailable — denying by default",
            serde_json::json!({}),
        );
        return true;
    }
    // The agent write gate itself (rows, where linked rows really are, the
    // links on the way, startup-code entries, either spelling of the data
    // volume), compared with the same full Unicode fold, so
    // `~/.SSH/authorized_keys`, `~/.ZSHRC` or `~/.zſhrc` can't slip past.
    crate::security_manifest::protected_rows().blocks_write(resolved)
}

/// Reject credential-style basenames so a stray click can't overwrite or
/// read `~/.env`, `~/credentials.json`, etc. (would otherwise be inside
/// home and outside the explicit denylist above). Same manifest rule as the
/// agent fs gate.
fn is_credential_basename(resolved: &std::path::Path) -> bool {
    crate::security_manifest::manifest().is_credential_basename(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_relative_and_traversal() {
        assert!(validate_write_dest("").is_err());
        assert!(validate_write_dest("   ").is_err());
        assert!(validate_write_dest("relative/path").is_err());
        // `..` rejected outright.
        assert!(validate_write_dest("/tmp/../etc/foo").is_err());

        assert!(validate_read_src("").is_err());
        assert!(validate_read_src("relative/path").is_err());
        assert!(validate_read_src("/tmp/../etc/foo").is_err());
    }

    #[test]
    fn rejects_a_place_that_makes_or_is_in_a_git_directory() {
        let t = tempfile::tempdir().unwrap();
        let d = std::fs::canonicalize(t.path()).unwrap();
        for sub in ["repo/objects", "repo/refs", "plain"] {
            std::fs::create_dir_all(d.join(sub)).unwrap();
        }
        let at = |r: &str| d.join(r).to_string_lossy().into_owned();
        assert!(validate_write_dest(&at("repo/HEAD")).is_err());
        assert!(validate_write_dest(&at("plain/HEAD")).is_ok());
        std::fs::write(d.join("repo/HEAD"), "ref: x\n").unwrap();
        assert!(validate_write_dest(&at("repo/backup.json")).is_err());
        assert!(validate_write_dest(&at("plain/backup.json")).is_ok());
    }

    #[test]
    fn rejects_credential_basenames_in_home() {
        if let Some(home) = dirs::home_dir() {
            let p = home.join(".env");
            assert!(is_credential_basename(&p));
            let p2 = home.join("credentials.json");
            assert!(is_credential_basename(&p2));
            let p3 = home.join("Downloads/notes.txt");
            assert!(!is_credential_basename(&p3));
        }
    }

    #[test]
    fn denies_system_and_per_user_dirs() {
        // Pure-path containment check — no fs access needed.
        assert!(is_denied(std::path::Path::new("/etc/passwd")));
        assert!(is_denied(std::path::Path::new("/System/Library/foo")));
        if let Some(home) = dirs::home_dir() {
            assert!(is_denied(&home.join(".ssh/id_rsa")));
            assert!(is_denied(&home.join(".aws/credentials")));
        }
        // Non-denylisted user path still passes.
        if let Some(home) = dirs::home_dir() {
            assert!(!is_denied(&home.join("Downloads/foo.json")));
        }
    }

    #[test]
    fn denies_unicode_folded_spellings_of_protected_files() {
        if let Some(home) = dirs::home_dir() {
            assert!(is_denied(&home.join(".z\u{17F}hrc")));
            assert!(is_denied(&home.join(".\u{17F}\u{17F}h/authorized_keys")));
            assert!(is_denied(&home.join(".\u{212A}ube/config")));
            assert!(is_credential_basename(&home.join("proj/.e\u{200C}nv")));
            assert!(!is_denied(&home.join("Documents/caf\u{E9}.json")));
        }
    }

    #[test]
    fn refuses_a_new_lookalike_hidden_file_and_allows_plain_names() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let bad = root.join(".zl\u{17F}gin").to_string_lossy().into_owned();
        assert!(validate_write_dest(&bad)
            .unwrap_err()
            .contains("plain name"));
        let ok = root
            .join("backup-caf\u{E9}.json")
            .to_string_lossy()
            .into_owned();
        assert!(validate_write_dest(&ok).is_ok());
    }

    #[test]
    fn a_source_is_judged_by_the_name_it_has_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join(".pgpass"), "h:5432:db:u:pw").unwrap();
        std::fs::write(root.join("export.json"), "{}").unwrap();
        let at = |n: &str| root.join(n).to_string_lossy().into_owned();
        for n in [".pgpass", ".PGPASS", ".pgpa\u{1E9E}"] {
            assert!(validate_read_src(&at(n)).is_err(), "{n}");
        }
        assert_eq!(
            validate_read_src(&at("export.json")),
            Ok(root.join("export.json"))
        );
    }

    #[test]
    fn denies_case_folded_dirs_and_basenames() {
        // Sec audit round 2: case-insensitive volumes (APFS) must not let a
        // case-folded dest bypass this renderer-reachable write denylist.
        assert!(is_denied(std::path::Path::new("/ETC/passwd")));
        assert!(is_denied(std::path::Path::new(
            "/private/ETC/master.passwd"
        )));
        if let Some(home) = dirs::home_dir() {
            assert!(is_denied(&home.join(".SSH/authorized_keys")));
            assert!(is_denied(&home.join(".AWS/credentials")));
            assert!(is_denied(&home.join(".ZSHRC")));
            assert!(is_denied(&home.join("Library/LAUNCHAGENTS/evil.plist")));
            assert!(is_credential_basename(&home.join(".ENV")));
            assert!(is_credential_basename(&home.join("project/Credentials")));
            // Component-wise: a mere prefix sibling is still allowed.
            assert!(!is_denied(&home.join(".sshfoo/x")));
        }
    }
}
