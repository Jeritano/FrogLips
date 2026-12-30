//! When the proxy resolves names, this app cannot see which address a site
//! has. Web tools may then only run if the proxy itself keeps them off the
//! user's network: Tor refuses private destinations, and for any other proxy
//! the user has to confirm it.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::{
    configured_proxy, not_proxied_for, outbound_hold, proxy_label, proxy_resolves_names, proxy_url,
    with_proxy_state,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// How long a detected Tor proxy is trusted before it is probed again.
const TOR_TTL: Duration = Duration::from_secs(600);

static LAST_TOR: Mutex<Option<(String, Instant)>> = Mutex::new(None);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ProxyKind {
    Tor,
    Other,
    Down,
}

/// What the Privacy panel shows about the proxy.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ProxyStatus {
    pub enabled: bool,
    pub url: Option<String>,
    /// Whether the proxy answers; null when none is set.
    pub reachable: Option<bool>,
    /// The proxy looks up names, so nothing is looked up on this Mac.
    pub remote_dns: bool,
    /// The user has to confirm the proxy cannot reach their local network
    /// before web tools may use it.
    pub needs_confirmation: bool,
    /// Why requests that use the proxy wait until the proxy choice is saved.
    pub held: Option<String>,
    /// Outbound paths that do not use the proxy yet.
    pub not_covered: Vec<String>,
    /// While none is set here: the proxy macOS network settings use, which
    /// Froglips does not.
    pub system_proxy: Option<super::SystemProxy>,
}

pub async fn proxy_status() -> ProxyStatus {
    let url = configured_proxy();
    let kind = match &url {
        Some(u) => Some(probe(u).await),
        None => None,
    };
    let remote_dns = url.as_deref().is_some_and(super::resolves_names);
    let not_covered = not_proxied_for(url.as_deref());
    ProxyStatus {
        enabled: url.is_some(),
        reachable: kind.map(|k| k != ProxyKind::Down),
        remote_dns,
        needs_confirmation: remote_dns && kind == Some(ProxyKind::Other) && !confirmed(),
        system_proxy: url.is_none().then(super::system_proxy).flatten(),
        url,
        held: outbound_hold(),
        not_covered,
    }
}

/// Error unless private destinations are out of reach for names sent to the
/// active proxy. Always fine when names are resolved and checked on this Mac.
pub async fn ensure_proxy_confined() -> Result<(), String> {
    let Some(url) = proxy_url() else {
        return Ok(());
    };
    if !proxy_resolves_names() || confirmed() {
        return Ok(());
    }
    {
        let last = LAST_TOR.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(&*last, Some((u, at)) if *u == url && at.elapsed() < TOR_TTL) {
            return Ok(());
        }
    }
    match probe(&url).await {
        ProxyKind::Tor => {
            *LAST_TOR.lock().unwrap_or_else(|e| e.into_inner()) = Some((url, Instant::now()));
            Ok(())
        }
        ProxyKind::Down => Err(format!(
            "the proxy {} is not answering. Start it, or change it in the Privacy panel",
            proxy_label(&url)
        )),
        ProxyKind::Other => Err(format!(
            "the proxy {} is not Tor, so Froglips cannot tell whether a site leads back into \
             your local network. To use it for web tools and for MCP sign-in at another site, open \
             the Privacy panel and confirm that this proxy cannot reach your local network",
            proxy_label(&url)
        )),
    }
}

fn confirmed() -> bool {
    with_proxy_state(|p| p.url.is_some() && p.url == p.confirmed)
}

async fn probe(url: &str) -> ProxyKind {
    // No request goes out through an address the clients cannot read.
    if !super::client_takes(url) {
        return ProxyKind::Down;
    }
    let Some((scheme, host, port)) = url::Url::parse(url).ok().and_then(|u| {
        let host = u.host_str()?.trim_matches(['[', ']']).to_string();
        Some((u.scheme().to_string(), host, u.port_or_known_default()?))
    }) else {
        return ProxyKind::Down;
    };
    let connect = TcpStream::connect((host.as_str(), port));
    let Ok(Ok(stream)) = tokio::time::timeout(CONNECT_TIMEOUT, connect).await else {
        return ProxyKind::Down;
    };
    if !scheme.starts_with("socks5") {
        return ProxyKind::Other;
    }
    match tokio::time::timeout(CONNECT_TIMEOUT, answers_tor_resolve(stream)).await {
        Ok(Ok(true)) => ProxyKind::Tor,
        _ => ProxyKind::Other,
    }
}

/// Tor extends SOCKS5 with a RESOLVE command and answers it at once when the
/// name is already an address. Other proxies reject the command.
async fn answers_tor_resolve(mut s: TcpStream) -> std::io::Result<bool> {
    const NAME: &[u8] = b"1.1.1.1";
    s.write_all(&[5, 1, 0]).await?;
    let mut hello = [0u8; 2];
    s.read_exact(&mut hello).await?;
    if hello != [5, 0] {
        return Ok(false);
    }
    let mut req = vec![5, 0xf0, 0, 3, NAME.len() as u8];
    req.extend_from_slice(NAME);
    req.extend_from_slice(&[0, 0]);
    s.write_all(&req).await?;
    let mut reply = [0u8; 8];
    s.read_exact(&mut reply).await?;
    Ok(reply == [5, 0, 0, 1, 1, 1, 1, 1])
}

#[cfg(test)]
mod tests {
    use super::super::{set_confirmed_proxy, set_proxy};
    use super::*;

    /// A SOCKS5 server that answers one RESOLVE with `reply`.
    async fn fake_socks(reply: [u8; 10]) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut hello = [0u8; 3];
                if s.read_exact(&mut hello).await.is_err() {
                    continue;
                }
                let _ = s.write_all(&[5, 0]).await;
                let mut req = [0u8; 14];
                if s.read_exact(&mut req).await.is_ok() && req[1] == 0xf0 {
                    let _ = s.write_all(&reply).await;
                }
            }
        });
        format!("socks5h://127.0.0.1:{port}")
    }

    #[tokio::test]
    async fn tor_is_recognised_and_accepted() {
        let url = fake_socks([5, 0, 0, 1, 1, 1, 1, 1, 0, 0]).await;
        set_proxy(Some(url));
        assert_eq!(ensure_proxy_confined().await, Ok(()));
        let st = proxy_status().await;
        assert_eq!(st.reachable, Some(true));
        assert!(st.remote_dns && !st.needs_confirmation);
    }

    #[tokio::test]
    async fn other_proxies_need_the_users_confirmation() {
        // 7 = command not supported, the standard answer to RESOLVE.
        let url = fake_socks([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        set_proxy(Some(url.clone()));
        let err = ensure_proxy_confined().await.unwrap_err();
        assert!(err.contains("Privacy panel"), "{err}");
        assert!(proxy_status().await.needs_confirmation);

        set_confirmed_proxy(Some(url));
        assert_eq!(ensure_proxy_confined().await, Ok(()));
        assert!(!proxy_status().await.needs_confirmation);

        // The confirmation belongs to that proxy, not to the next one.
        let other = fake_socks([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        set_proxy(Some(other));
        assert!(ensure_proxy_confined().await.is_err());
    }

    #[tokio::test]
    async fn no_confirmation_needed_when_names_are_checked_here() {
        assert_eq!(ensure_proxy_confined().await, Ok(()));
        set_proxy(Some("socks5://127.0.0.1:1".into()));
        assert_eq!(ensure_proxy_confined().await, Ok(()));
    }

    #[tokio::test]
    async fn a_hold_is_reported_with_the_saved_proxy() {
        set_proxy(Some("socks5h://127.0.0.1:1".into()));
        super::super::hold_outbound("settings could not be read");
        let st = proxy_status().await;
        assert_eq!(st.url.as_deref(), Some("socks5h://127.0.0.1:1"));
        assert_eq!(st.held.as_deref(), Some("settings could not be read"));
        assert!(!st.not_covered.is_empty());
        super::super::resume_outbound();
        assert_eq!(proxy_status().await.held, None);
    }

    #[tokio::test]
    async fn a_dead_proxy_is_reported_without_its_password() {
        set_proxy(Some("socks5h://user:secret@127.0.0.1:1".into()));
        let err = ensure_proxy_confined().await.unwrap_err();
        assert!(err.contains("not answering"), "{err}");
        assert!(!err.contains("secret"), "{err}");
    }
}
