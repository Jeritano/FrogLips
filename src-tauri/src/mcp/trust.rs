//! What the user confirmed on this Mac for each MCP server: the exact launch
//! it may run (or address it may connect to), and the tool list it showed.
//!
//! Kept in the local secret store (account `mcp_trust:<name>`), which neither
//! the webview nor settings.json can write. A launch is recorded only from a
//! native dialog; a server whose launch is not recorded is never started.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
struct Record {
    /// The confirmed launch: [`stdio_launch`] or [`remote_launch`].
    launch: String,
    /// Hash of the tool list the user accepted (or first saw) for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tools: Option<String>,
}

fn account(name: &str) -> String {
    format!("mcp_trust:{name}")
}

#[cfg(not(test))]
mod store {
    pub fn get(account: &str) -> Option<String> {
        crate::settings::keychain_get(account)
    }
    pub fn set(account: &str, value: &str) -> bool {
        crate::settings::keychain_set_account(account, value)
    }
    pub fn delete(account: &str) {
        crate::settings::keychain_delete_account(account)
    }
}

// Tests keep records in memory so they never race tests that move the
// settings directory.
#[cfg(test)]
mod store {
    use once_cell::sync::Lazy;
    use parking_lot::Mutex;
    use std::collections::HashMap;
    static MEM: Lazy<Mutex<HashMap<String, String>>> = Lazy::new(|| Mutex::new(HashMap::new()));
    pub fn get(account: &str) -> Option<String> {
        MEM.lock().get(account).cloned()
    }
    pub fn set(account: &str, value: &str) -> bool {
        MEM.lock().insert(account.to_string(), value.to_string());
        true
    }
    pub fn delete(account: &str) {
        MEM.lock().remove(account);
    }
}

fn read(name: &str) -> Option<Record> {
    store::get(&account(name)).and_then(|raw| serde_json::from_str(&raw).ok())
}

fn write(name: &str, rec: &Record) -> bool {
    serde_json::to_string(rec).is_ok_and(|text| store::set(&account(name), &text))
}

/// Launch identity of a local server, from [`super::LocalLaunch::identity`]
/// (program, arguments and every variable with its value).
pub fn stdio_launch(binding: &str) -> String {
    format!("stdio:{binding}")
}

/// Launch identity of a remote server: its exact address.
pub fn remote_launch(url: &str) -> String {
    format!("remote:{url}")
}

/// Whether the user confirmed exactly this launch for `name`.
pub fn has_consent(name: &str, launch: &str) -> bool {
    read(name).is_some_and(|r| r.launch == launch)
}

/// Record that the user confirmed this launch. Another launch recorded
/// before is replaced, and with it the tool list it had.
pub fn record_consent(name: &str, launch: &str) -> bool {
    match read(name) {
        Some(r) if r.launch == launch => true,
        _ => write(
            name,
            &Record {
                launch: launch.to_string(),
                tools: None,
            },
        ),
    }
}

/// Forget everything recorded for `name`.
pub fn forget(name: &str) {
    store::delete(&account(name));
}

/// How a server's current tool list compares with the one recorded for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolsState {
    /// The list the user accepted.
    Accepted,
    /// First connect of this launch: recorded now, shown for review.
    New,
    /// Differs from the accepted list: its tools stay off until reviewed.
    Changed,
}

/// Compare `hash` with the list recorded for this launch. On the first
/// connect of a confirmed launch the list is recorded.
pub fn check_tools(name: &str, launch: &str, hash: &str) -> ToolsState {
    match read(name) {
        Some(r) if r.launch == launch => match r.tools.as_deref() {
            Some(h) if h == hash => ToolsState::Accepted,
            Some(_) => ToolsState::Changed,
            None => {
                write(
                    name,
                    &Record {
                        tools: Some(hash.to_string()),
                        ..r
                    },
                );
                ToolsState::New
            }
        },
        // Not a confirmed launch (it would not have started): nothing to keep.
        _ => ToolsState::Changed,
    }
}

/// Record `hash` as the accepted list of this confirmed launch.
pub fn accept_tools(name: &str, launch: &str, hash: &str) -> bool {
    match read(name) {
        Some(r) if r.launch == launch => write(
            name,
            &Record {
                tools: Some(hash.to_string()),
                ..r
            },
        ),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consent_covers_one_exact_launch() {
        let name = "trust-t1";
        let a = stdio_launch("binding-a");
        assert!(!has_consent(name, &a));
        assert!(record_consent(name, &a));
        assert!(has_consent(name, &a));
        assert!(!has_consent(name, &stdio_launch("binding-b")));
        assert!(!has_consent(name, &remote_launch("binding-a")));
        assert!(!has_consent("trust-t1-other", &a));
        forget(name);
        assert!(!has_consent(name, &a));
    }

    #[test]
    fn tool_list_is_recorded_once_and_a_change_is_reported() {
        let name = "trust-t2";
        let launch = remote_launch("https://mcp.example.com/mcp");
        assert!(record_consent(name, &launch));
        assert_eq!(check_tools(name, &launch, "h1"), ToolsState::New);
        assert_eq!(check_tools(name, &launch, "h1"), ToolsState::Accepted);
        assert_eq!(check_tools(name, &launch, "h2"), ToolsState::Changed);
        // A change is not recorded by looking at it.
        assert_eq!(check_tools(name, &launch, "h2"), ToolsState::Changed);
        assert!(accept_tools(name, &launch, "h2"));
        assert_eq!(check_tools(name, &launch, "h2"), ToolsState::Accepted);
        // Confirming another launch starts its tool list afresh.
        let other = remote_launch("https://other.example/mcp");
        assert!(record_consent(name, &other));
        assert_eq!(check_tools(name, &other, "h2"), ToolsState::New);
        // Re-confirming the same launch keeps its list.
        assert!(record_consent(name, &other));
        assert_eq!(check_tools(name, &other, "h3"), ToolsState::Changed);
        forget(name);
    }

    #[test]
    fn nothing_is_accepted_for_a_launch_that_was_not_confirmed() {
        let name = "trust-t3";
        let launch = stdio_launch("x");
        assert_eq!(check_tools(name, &launch, "h"), ToolsState::Changed);
        assert!(!accept_tools(name, &launch, "h"));
        assert!(!has_consent(name, &launch));
    }
}
