//! The proxy that macOS network settings name. Froglips never routes through
//! it; the Privacy panel names it while no proxy is set there, so a user who
//! needs it to reach the internet can enter it.

/// A proxy from macOS network settings, for the Privacy panel.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct SystemProxy {
    /// What macOS network settings use, in words.
    pub label: String,
    /// The same proxy as an address the Privacy panel takes, when it has one.
    pub url: Option<String>,
}

/// One value from the macOS proxy settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Value {
    Number(i64),
    Text(String),
}

/// The proxy macOS network settings use now, if any. Reads the settings only;
/// nothing is connected to.
pub fn system_proxy() -> Option<SystemProxy> {
    #[cfg(target_os = "macos")]
    {
        macos::read()
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// The first proxy the settings turn on, read through `get`: a web proxy,
/// then SOCKS, then automatic configuration.
pub(crate) fn describe(get: impl Fn(&str) -> Option<Value>) -> Option<SystemProxy> {
    let on = |key: &str| matches!(get(key), Some(Value::Number(n)) if n != 0);
    let text = |key: &str| match get(key) {
        Some(Value::Text(t)) => Some(t),
        _ => None,
    };
    let port = |key: &str| match get(key) {
        Some(Value::Number(n)) => u16::try_from(n).ok().filter(|p| *p != 0),
        _ => None,
    };
    for (kind, prefix, scheme) in [
        ("HTTPS", "HTTPS", "http"),
        ("HTTP", "HTTP", "http"),
        ("SOCKS", "SOCKS", "socks5h"),
    ] {
        if !on(&format!("{prefix}Enable")) {
            continue;
        }
        let (Some(host), Some(port)) = (
            text(&format!("{prefix}Proxy")),
            port(&format!("{prefix}Port")),
        ) else {
            continue;
        };
        if let Some((shown, url)) = proxy_address(scheme, &host, port) {
            return Some(SystemProxy {
                label: format!("the {kind} proxy {shown}"),
                url: Some(url),
            });
        }
    }
    if on("ProxyAutoConfigEnable") {
        return Some(SystemProxy {
            label: "a proxy configuration file (PAC)".into(),
            url: None,
        });
    }
    if on("ProxyAutoDiscoveryEnable") {
        return Some(SystemProxy {
            label: "automatic proxy discovery".into(),
            url: None,
        });
    }
    None
}

/// `host:port` as shown, and as a `scheme://` address, when the host is a
/// plain name or address.
fn proxy_address(scheme: &str, host: &str, port: u16) -> Option<(String, String)> {
    let host = host.trim();
    let bracketed = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let parsed = url::Url::parse(&format!("{scheme}://{bracketed}:{port}")).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || !matches!(parsed.path(), "" | "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let name = parsed.host_str().filter(|h| !h.is_empty())?;
    let shown = format!("{name}:{port}");
    let url = format!("{scheme}://{shown}");
    Some((shown, url))
}

#[cfg(target_os = "macos")]
mod macos {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;

    use super::{describe, SystemProxy, Value};

    #[link(name = "SystemConfiguration", kind = "framework")]
    extern "C" {
        fn SCDynamicStoreCopyProxies(store: *const std::ffi::c_void) -> CFDictionaryRef;
    }

    pub(super) fn read() -> Option<SystemProxy> {
        // SAFETY: a null store reads the current settings. The dictionary
        // returned, if any, belongs to the caller (the Create rule).
        let raw = unsafe { SCDynamicStoreCopyProxies(std::ptr::null()) };
        if raw.is_null() {
            return None;
        }
        // SAFETY: not NULL, and owned by us (the Create rule). Its keys are strings.
        let settings: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        describe(|key| {
            let value = settings.find(CFString::new(key))?;
            if let Some(n) = value.downcast::<CFNumber>() {
                return n.to_i64().map(Value::Number);
            }
            value
                .downcast::<CFString>()
                .map(|s| Value::Text(s.to_string()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn settings(pairs: &[(&str, Value)]) -> HashMap<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    fn read(map: &HashMap<String, Value>) -> Option<SystemProxy> {
        describe(|k| map.get(k).cloned())
    }

    use Value::{Number as N, Text as T};

    #[test]
    fn names_the_proxy_macos_uses_and_how_to_enter_it() {
        let web = settings(&[
            ("HTTPEnable", N(1)),
            ("HTTPProxy", T("proxy.corp.example".into())),
            ("HTTPPort", N(3128)),
            ("HTTPSEnable", N(1)),
            ("HTTPSProxy", T("secure.corp.example".into())),
            ("HTTPSPort", N(8443)),
        ]);
        assert_eq!(
            read(&web),
            Some(SystemProxy {
                label: "the HTTPS proxy secure.corp.example:8443".into(),
                url: Some("http://secure.corp.example:8443".into()),
            })
        );
        let socks = settings(&[
            ("SOCKSEnable", N(1)),
            ("SOCKSProxy", T("fe80::1".into())),
            ("SOCKSPort", N(1080)),
        ]);
        assert_eq!(
            read(&socks).unwrap().url.as_deref(),
            Some("socks5h://[fe80::1]:1080")
        );
        let pac = settings(&[
            ("ProxyAutoConfigEnable", N(1)),
            (
                "ProxyAutoConfigURLString",
                T("http://wpad.example/proxy.pac".into()),
            ),
        ]);
        assert_eq!(read(&pac).unwrap().url, None);
        assert!(read(&settings(&[("ProxyAutoDiscoveryEnable", N(1))])).is_some());
    }

    #[test]
    fn nothing_is_named_when_macos_uses_no_proxy() {
        assert_eq!(read(&settings(&[])), None);
        // Filled in but turned off.
        let off = settings(&[
            ("HTTPEnable", N(0)),
            ("HTTPProxy", T("proxy.corp.example".into())),
            ("HTTPPort", N(3128)),
            ("ProxyAutoConfigEnable", N(0)),
        ]);
        assert_eq!(read(&off), None);
        // Turned on without a usable address.
        for (host, port) in [("", 3128), ("proxy.corp.example", 0), ("a b", 80)] {
            let bad = settings(&[
                ("HTTPEnable", N(1)),
                ("HTTPProxy", T(host.into())),
                ("HTTPPort", N(port)),
            ]);
            assert_eq!(read(&bad), None, "{host}:{port}");
        }
        let odd = settings(&[
            ("HTTPEnable", N(1)),
            ("HTTPProxy", T("user@proxy.corp.example/x".into())),
            ("HTTPPort", N(3128)),
        ]);
        assert_eq!(read(&odd), None);
    }

    #[test]
    fn reading_the_macos_settings_works() {
        // Whatever this Mac uses, the answer is well formed.
        if let Some(p) = system_proxy() {
            assert!(!p.label.is_empty());
        }
    }
}
