//! Remote MCP credentials in the local secret store.
//!
//! Every stored bearer token and OAuth grant is bound to the server origin
//! (`scheme://host[:port]`) it was issued for, and is only ever handed back for
//! a URL with that same origin. A token saved under a server name can therefore
//! never be sent to a different server that later reuses the name.

use serde::{Deserialize, Serialize};

use super::oauth::OauthCreds;

/// Backing secret store; the app uses the Keychain-backed settings store.
trait SecretStore {
    fn get(&self, account: &str) -> Option<String>;
    fn set(&self, account: &str, value: &str) -> bool;
    fn delete(&self, account: &str);
}

struct AppStore;

impl SecretStore for AppStore {
    fn get(&self, account: &str) -> Option<String> {
        crate::settings::keychain_get(account)
    }
    fn set(&self, account: &str, value: &str) -> bool {
        crate::settings::keychain_set_account(account, value)
    }
    fn delete(&self, account: &str) {
        crate::settings::keychain_delete_account(account)
    }
}

fn token_account(name: &str) -> String {
    format!("mcp:{name}")
}

fn oauth_account(name: &str) -> String {
    format!("mcp_oauth:{name}")
}

/// Canonical origin of `url` (default ports elided), or `None` if it has none.
pub fn origin_of(url: &str) -> Option<String> {
    match url::Url::parse(url).ok()?.origin() {
        o @ url::Origin::Tuple(..) => Some(o.ascii_serialization()),
        url::Origin::Opaque(_) => None,
    }
}

/// Host (and non-default port) of a URL or origin, for messages to the user.
pub fn display_host(url_or_origin: &str) -> String {
    url::Url::parse(url_or_origin)
        .ok()
        .and_then(|u| {
            u.host_str().map(|h| match u.port() {
                Some(p) => format!("{h}:{p}"),
                None => h.to_string(),
            })
        })
        .unwrap_or_else(|| "another server".to_string())
}

#[derive(Serialize, Deserialize)]
struct BoundToken {
    origin: String,
    token: String,
}

/// Result of looking up a saved credential for a server name + URL.
#[derive(Debug, PartialEq, Eq)]
pub enum Saved<T> {
    /// Nothing is stored under this name.
    Missing,
    /// Stored for exactly this origin.
    Match(T),
    /// Stored for a different server; must not be used here.
    OtherServer { host: String },
    /// Stored without an origin (older format); must not be used.
    Unbound,
}

/// Saved OAuth grant for `name`, only if it was issued for `url`'s origin.
pub fn load_oauth(name: &str, url: &str) -> Saved<OauthCreds> {
    load_oauth_in(&AppStore, name, url)
}

fn load_oauth_in(store: &dyn SecretStore, name: &str, url: &str) -> Saved<OauthCreds> {
    let Some(want) = origin_of(url) else {
        return Saved::Missing;
    };
    let Some(raw) = store.get(&oauth_account(name)) else {
        return Saved::Missing;
    };
    let Ok(creds) = serde_json::from_str::<OauthCreds>(&raw) else {
        return Saved::Unbound;
    };
    match origin_of(&creds.resource) {
        Some(o) if o == want => Saved::Match(creds),
        Some(o) => Saved::OtherServer {
            host: display_host(&o),
        },
        None => Saved::Unbound,
    }
}

/// Saved bearer token for `name`, only if it was stored for `url`'s origin.
pub fn load_token(name: &str, url: &str) -> Saved<String> {
    load_token_in(&AppStore, name, url)
}

/// A token in the older unbound format is accepted only when an OAuth grant
/// for this same origin vouches for it; that grant's access token is then used
/// and stored in the bound format.
fn load_token_in(store: &dyn SecretStore, name: &str, url: &str) -> Saved<String> {
    let Some(want) = origin_of(url) else {
        return Saved::Missing;
    };
    let from_grant = |fallback: Saved<String>| match load_oauth_in(store, name, url) {
        Saved::Match(c) => {
            store_token_in(store, name, url, &c.access_token);
            Saved::Match(c.access_token)
        }
        Saved::OtherServer { host } if fallback == Saved::Missing => Saved::OtherServer { host },
        _ => fallback,
    };
    let Some(raw) = store.get(&token_account(name)) else {
        return from_grant(Saved::Missing);
    };
    match serde_json::from_str::<BoundToken>(&raw) {
        Ok(b) if b.origin == want => Saved::Match(b.token),
        Ok(b) => Saved::OtherServer {
            host: display_host(&b.origin),
        },
        Err(_) => from_grant(Saved::Unbound),
    }
}

/// Store a bearer token for `name`, bound to `url`'s origin.
pub fn store_token(name: &str, url: &str, token: &str) -> bool {
    store_token_in(&AppStore, name, url, token)
}

fn store_token_in(store: &dyn SecretStore, name: &str, url: &str, token: &str) -> bool {
    let Some(origin) = origin_of(url) else {
        return false;
    };
    let Ok(json) = serde_json::to_string(&BoundToken {
        origin,
        token: token.to_string(),
    }) else {
        return false;
    };
    store.set(&token_account(name), &json)
}

/// Store an OAuth grant (bound through its `resource`) and its access token.
pub fn store_oauth(name: &str, creds: &OauthCreds) -> bool {
    store_oauth_in(&AppStore, name, creds)
}

fn store_oauth_in(store: &dyn SecretStore, name: &str, creds: &OauthCreds) -> bool {
    let Ok(json) = serde_json::to_string(creds) else {
        return false;
    };
    store.set(&oauth_account(name), &json)
        && store_token_in(store, name, &creds.resource, &creds.access_token)
}

/// Drop only the OAuth grant for `name` (a pasted token replaces it).
pub fn delete_oauth(name: &str) {
    AppStore.delete(&oauth_account(name));
}

/// Drop every credential stored for `name`.
pub fn delete_all(name: &str) {
    delete_all_in(&AppStore, name)
}

fn delete_all_in(store: &dyn SecretStore, name: &str) {
    store.delete(&token_account(name));
    store.delete(&oauth_account(name));
}

/// What the UI should say about a saved token before connecting.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct TokenStatus {
    /// "none" | "match" | "other" | "unbound"
    pub state: &'static str,
    /// Host the saved token belongs to (for "match" / "other").
    pub host: Option<String>,
}

pub fn token_status(name: &str, url: &str) -> TokenStatus {
    token_status_in(&AppStore, name, url)
}

fn token_status_in(store: &dyn SecretStore, name: &str, url: &str) -> TokenStatus {
    match load_token_in(store, name, url) {
        Saved::Missing => TokenStatus {
            state: "none",
            host: None,
        },
        Saved::Match(_) => TokenStatus {
            state: "match",
            host: Some(display_host(url)),
        },
        Saved::OtherServer { host } => TokenStatus {
            state: "other",
            host: Some(host),
        },
        Saved::Unbound => TokenStatus {
            state: "unbound",
            host: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MemStore(RefCell<HashMap<String, String>>);

    impl SecretStore for MemStore {
        fn get(&self, account: &str) -> Option<String> {
            self.0.borrow().get(account).cloned()
        }
        fn set(&self, account: &str, value: &str) -> bool {
            self.0
                .borrow_mut()
                .insert(account.to_string(), value.to_string());
            true
        }
        fn delete(&self, account: &str) {
            self.0.borrow_mut().remove(account);
        }
    }

    fn creds(resource: &str, access: &str) -> OauthCreds {
        OauthCreds {
            access_token: access.into(),
            refresh_token: Some("rt".into()),
            token_endpoint: "https://auth.example/token".into(),
            client_id: "cid".into(),
            client_secret: None,
            resource: resource.into(),
            local_network: None,
        }
    }

    #[test]
    fn origin_normalizes_default_port_and_case() {
        assert_eq!(
            origin_of("https://Host.Example:443/mcp?x=1").as_deref(),
            Some("https://host.example")
        );
        assert_eq!(
            origin_of("http://127.0.0.1:9000/mcp").as_deref(),
            Some("http://127.0.0.1:9000")
        );
        assert_eq!(origin_of("not a url"), None);
    }

    #[test]
    fn token_is_returned_only_for_its_own_origin() {
        let s = MemStore::default();
        assert!(store_token_in(
            &s,
            "srv",
            "https://good.example/mcp",
            "secret-1"
        ));
        assert_eq!(
            load_token_in(&s, "srv", "https://good.example/other-path"),
            Saved::Match("secret-1".into())
        );
        assert_eq!(
            load_token_in(&s, "srv", "https://evil.example/mcp"),
            Saved::OtherServer {
                host: "good.example".into()
            }
        );
        // Same host on another port or scheme is a different server.
        assert!(matches!(
            load_token_in(&s, "srv", "https://good.example:8443/mcp"),
            Saved::OtherServer { .. }
        ));
        assert!(matches!(
            load_token_in(&s, "srv", "http://good.example/mcp"),
            Saved::OtherServer { .. }
        ));
    }

    #[test]
    fn legacy_unbound_token_is_not_used() {
        let s = MemStore::default();
        s.set("mcp:old", "bare-token");
        assert_eq!(
            load_token_in(&s, "old", "https://any.example/mcp"),
            Saved::Unbound
        );
    }

    #[test]
    fn legacy_token_is_rebound_when_a_same_origin_grant_vouches_for_it() {
        let s = MemStore::default();
        s.set("mcp:o", "bare-token");
        let c = creds("https://good.example/mcp", "fresh-access");
        s.set("mcp_oauth:o", &serde_json::to_string(&c).unwrap());
        assert_eq!(
            load_token_in(&s, "o", "https://evil.example/mcp"),
            Saved::Unbound
        );
        assert_eq!(
            load_token_in(&s, "o", "https://good.example/mcp"),
            Saved::Match("fresh-access".into())
        );
        // Now stored bound; a different origin is refused.
        assert_eq!(
            load_token_in(&s, "o", "https://evil.example/mcp"),
            Saved::OtherServer {
                host: "good.example".into()
            }
        );
    }

    #[test]
    fn oauth_grant_is_bound_to_its_resource_origin() {
        let s = MemStore::default();
        assert!(store_oauth_in(
            &s,
            "g",
            &creds("https://good.example/mcp", "at")
        ));
        assert!(matches!(
            load_oauth_in(&s, "g", "https://good.example/mcp"),
            Saved::Match(_)
        ));
        assert!(matches!(
            load_oauth_in(&s, "g", "https://evil.example/mcp"),
            Saved::OtherServer { .. }
        ));
        assert_eq!(
            load_token_in(&s, "g", "https://good.example/mcp"),
            Saved::Match("at".into())
        );
        assert!(matches!(
            load_token_in(&s, "g", "https://evil.example/mcp"),
            Saved::OtherServer { .. }
        ));
    }

    #[test]
    fn grant_without_token_entry_still_refuses_other_origins() {
        let s = MemStore::default();
        let c = creds("https://good.example/mcp", "at");
        s.set("mcp_oauth:g", &serde_json::to_string(&c).unwrap());
        assert!(matches!(
            load_token_in(&s, "g", "https://evil.example/mcp"),
            Saved::OtherServer { .. }
        ));
    }

    #[test]
    fn delete_all_removes_token_and_grant() {
        let s = MemStore::default();
        assert!(store_oauth_in(
            &s,
            "d",
            &creds("https://good.example/mcp", "at")
        ));
        delete_all_in(&s, "d");
        assert_eq!(
            load_token_in(&s, "d", "https://good.example/mcp"),
            Saved::Missing
        );
        assert!(matches!(
            load_oauth_in(&s, "d", "https://good.example/mcp"),
            Saved::Missing
        ));
    }

    #[test]
    fn status_reports_which_host_a_saved_token_belongs_to() {
        let s = MemStore::default();
        assert_eq!(
            token_status_in(&s, "s", "https://a.example/mcp").state,
            "none"
        );
        store_token_in(&s, "s", "https://a.example/mcp", "t");
        let same = token_status_in(&s, "s", "https://a.example/mcp");
        assert_eq!(same.state, "match");
        assert_eq!(same.host.as_deref(), Some("a.example"));
        let other = token_status_in(&s, "s", "https://b.example/mcp");
        assert_eq!(other.state, "other");
        assert_eq!(other.host.as_deref(), Some("a.example"));
        s.set("mcp:s", "legacy");
        assert_eq!(
            token_status_in(&s, "s", "https://a.example/mcp").state,
            "unbound"
        );
    }
}
