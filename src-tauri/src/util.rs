//! Small shared helpers used across multiple backend modules. Kept here so
//! byte-identical logic isn't copy-pasted between modules.

use anyhow::{anyhow, Result};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// Max length for a user-supplied path before `expand_home` rejects it.
pub const MAX_PATH_LEN: usize = 4096;

/// Expand a leading `~` / `~/` to the user's home directory and reject
/// obviously invalid input (empty, oversized, embedded null).
pub fn expand_home(p: &str) -> Result<PathBuf> {
    if p.is_empty() || p.len() > MAX_PATH_LEN {
        return Err(anyhow!("path length invalid"));
    }
    if p.contains('\0') {
        return Err(anyhow!("path contains null byte"));
    }
    if let Some(rest) = p.strip_prefix("~/") {
        Ok(dirs::home_dir()
            .ok_or_else(|| anyhow!("home dir unavailable"))?
            .join(rest))
    } else if p == "~" {
        dirs::home_dir().ok_or_else(|| anyhow!("home dir unavailable"))
    } else {
        Ok(PathBuf::from(p))
    }
}

/// Directory holding Froglips runtime state (`~/.local-llm-app`: database,
/// archive, logs). Test builds use a per-process temp directory instead, so
/// the test suite can never read, migrate or clean up a real profile.
pub fn app_state_dir() -> Result<PathBuf> {
    #[cfg(test)]
    {
        static DIR: once_cell::sync::Lazy<PathBuf> = once_cell::sync::Lazy::new(|| {
            std::env::temp_dir().join(format!("froglips-test-state-{}", std::process::id()))
        });
        Ok(DIR.clone())
    }
    #[cfg(not(test))]
    {
        Ok(dirs::home_dir()
            .ok_or_else(|| anyhow!("cannot determine home directory"))?
            .join(".local-llm-app"))
    }
}

/// Serialize an `f32` slice to a little-endian byte blob (4 bytes/element).
/// Inverse of [`blob_to_vec`].
pub fn vec_to_blob(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for f in v {
        out.extend_from_slice(&f.to_le_bytes());
    }
    out
}

/// Decode a little-endian byte blob back into an `f32` vector. Inverse of
/// [`vec_to_blob`]; trailing bytes that don't form a full f32 are dropped.
pub fn blob_to_vec(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

/// Cheap, non-cryptographic xorshift PRNG word. Used only to avoid id
/// collisions on same-nanosecond calls. The thread-local seed is supplied by
/// the caller so callers keep independent streams.
pub fn xorshift(state: &std::cell::Cell<u32>) -> u32 {
    let mut x = state.get();
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    state.set(x);
    x
}

/// Current time in nanoseconds since the Unix epoch (0 on clock error).
pub fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Largest JSON settings file of a model (config, weight index) that is read.
pub const MODEL_JSON_CAP: u64 = 64 * 1024 * 1024;

/// Read a whole file of at most `cap` bytes. A larger file is an error of
/// kind `FileTooLarge`, also when it grows while it is read.
pub fn read_capped(path: &std::path::Path, cap: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read as _;
    let too_large = || {
        std::io::Error::new(
            std::io::ErrorKind::FileTooLarge,
            format!("{} is larger than {cap} bytes", path.display()),
        )
    };
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > cap {
        return Err(too_large());
    }
    let mut out = Vec::new();
    file.take(cap.saturating_add(1)).read_to_end(&mut out)?;
    if out.len() as u64 > cap {
        return Err(too_large());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_capped_refuses_files_over_the_cap() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("f.json");
        std::fs::write(&p, b"{\"a\":1}").unwrap();
        assert_eq!(read_capped(&p, 7).unwrap(), b"{\"a\":1}");
        let e = read_capped(&p, 6).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::FileTooLarge);
        assert_eq!(
            read_capped(&dir.path().join("none"), 6).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
    }

    #[test]
    fn test_builds_never_use_the_real_state_or_config_dirs() {
        let home = dirs::home_dir().unwrap();
        let state = app_state_dir().unwrap();
        assert!(state.starts_with(std::env::temp_dir()));
        assert!(!state.starts_with(home.join(".local-llm-app")));
        let db = crate::history::db_path().unwrap();
        assert!(
            db.starts_with(&state),
            "db path escaped the test dir: {db:?}"
        );
        let archive = crate::maintenance::archive_db_path().unwrap();
        assert!(archive.starts_with(&state));
        assert!(crate::logging::log_path().unwrap().starts_with(&state));
        let launchers = crate::mcp::launchers_dir().unwrap();
        assert!(
            launchers.starts_with(&state),
            "MCP launcher folder escaped the test dir: {launchers:?}"
        );
        assert!(
            !launchers.starts_with(home.join("Library/Application Support/com.joseph.froglips"))
        );
        if std::env::var("FROGLIPS_SETTINGS_DIR").map_or(true, |v| v.is_empty()) {
            let cfg = crate::settings::config_dir().unwrap();
            assert!(cfg.starts_with(&state));
        }
    }

    #[test]
    fn expand_home_rejects_invalid() {
        assert!(expand_home("").is_err());
        assert!(expand_home("with\0null").is_err());
        let big = "a".repeat(MAX_PATH_LEN + 1);
        assert!(expand_home(&big).is_err());
    }

    #[test]
    fn blob_roundtrips() {
        let v = vec![1.0_f32, -2.5, 3.125, 0.0];
        assert_eq!(blob_to_vec(&vec_to_blob(&v)), v);
    }
}
