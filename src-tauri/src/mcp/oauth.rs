//! One-click OAuth for remote MCP servers — the MCP authorization flow.
//!
//! Many remote MCP servers are OAuth 2.1 resource servers: an unauthenticated
//! request gets `401` and the user must otherwise paste an API key. This module
//! does the browser handshake instead, so "Connect" is one click:
//!
//!   1. **Discover** the authorization server from the MCP URL's origin
//!      (`/.well-known/oauth-protected-resource` → `authorization_servers[0]`,
//!      then that server's RFC 8414 / OIDC metadata). The metadata `issuer`
//!      must match the server it was fetched for.
//!   2. **Confirm** with the user, in a native dialog, when sign-in would go to
//!      a different site than the MCP server, naming every host involved.
//!   3. **Dynamically register** a public client (RFC 7591) with a loopback
//!      redirect URI — no pre-shared `client_id`.
//!   4. **Authorization Code + PKCE** (S256) through the system browser; a tiny
//!      loopback listener catches the redirect, ignoring any request that does
//!      not carry this flow's `state`, and checks the RFC 9207 `iss` value.
//!   5. **Exchange** the code for an access (+ refresh) token; `refresh()`
//!      renews it later.
//!
//! When the MCP server itself is public, nothing it advertises may point the
//! app at loopback or local-network addresses. Behind a proxy that looks names
//! up itself this app cannot see where a name leads, so sign-in metadata at
//! another site is then read only through Tor or a proxy the user confirmed
//! cannot reach the local network, as for web tools.
//!
//! Tokens never touch the webview — the caller persists them in the local
//! secret store and the remote transport sends them as `Authorization: Bearer`.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri_plugin_opener::OpenerExt as _;

use super::credentials::{display_host, origin_of};
use super::{AddrScope, HostPin};

const B64: base64::engine::general_purpose::GeneralPurpose =
    base64::engine::general_purpose::URL_SAFE_NO_PAD;
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
/// How long one loopback connection may take to send its request line.
const CALLBACK_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Loopback connections served at the same time during a sign-in; past this
/// the oldest is closed so the newest (the browser's redirect) is served.
const CALLBACK_MAX_CONNS: usize = 32;

/// OAuth endpoints carry credentials (the authorization code, the PKCE
/// `code_verifier`, and the refresh token), so they MUST use TLS. Plaintext
/// `http` is permitted ONLY for loopback (a local dev authorization server);
/// any other host over `http` is rejected. Non-`http(s)` schemes (e.g.
/// `file://`, `smb://`, custom URL-handlers) are rejected outright — important
/// because `authorization_endpoint` is handed to the system opener. All three
/// endpoints come from server-controlled discovery JSON, so this is the gate
/// that stops a malicious AS from exfiltrating the PKCE secret in cleartext or
/// abusing a native URL-handler.
fn secure_endpoint(raw: &str) -> Result<()> {
    let url = url::Url::parse(raw).context("parse oauth endpoint")?;
    match url.scheme() {
        "https" => Ok(()),
        "http" => {
            let host = url.host_str().unwrap_or("");
            let loopback = host == "localhost"
                || host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .map(|ip| ip.is_loopback())
                    .unwrap_or(false);
            if loopback {
                Ok(())
            } else {
                bail!("oauth endpoint must use https (got plaintext http): {raw}")
            }
        }
        s => bail!("oauth endpoint has unsupported scheme '{s}': {raw}"),
    }
}

/// Credentials persisted after a successful flow. Stored as JSON under the
/// secret-store account `mcp_oauth:<name>` (see `credentials`), bound to the
/// origin of `resource`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OauthCreds {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_endpoint: String,
    pub client_id: String,
    /// Set only if the AS issued a confidential client (ignored our `none`
    /// auth-method request); sent on token exchange + refresh when present.
    pub client_secret: Option<String>,
    /// The MCP server URL — used as the RFC 8707 `resource` indicator.
    pub resource: String,
    /// Whether sign-in treated the server as local (so its token endpoint may
    /// be a local address). Refresh keeps this decision; absent in grants
    /// saved by older versions, which decide again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_network: Option<bool>,
}

#[derive(Deserialize)]
struct ProtectedResourceMeta {
    resource: Option<String>,
    authorization_servers: Option<Vec<String>>,
    scopes_supported: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct AuthServerMeta {
    issuer: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    #[serde(default)]
    authorization_response_iss_parameter_supported: bool,
}

#[derive(Deserialize)]
struct TokenResp {
    access_token: String,
    refresh_token: Option<String>,
}

/// Everything learned from discovery that the rest of the flow depends on.
struct Discovery {
    meta: AuthServerMeta,
    scope: Option<String>,
    /// Issuer identifier a callback `iss` must equal.
    issuer: String,
    /// How far URLs taken from the server's documents may reach.
    addr_scope: AddrScope,
    /// Addresses of the server's own host, fixed when `addr_scope` was decided.
    pin: Option<HostPin>,
}

/// Fill `buf` with CSPRNG bytes, base64url (no pad) encoded.
fn random_b64(len: usize) -> Result<String> {
    let mut buf = vec![0u8; len];
    getrandom::getrandom(&mut buf).map_err(|e| anyhow!("getrandom: {e}"))?;
    Ok(B64.encode(&buf))
}

/// PKCE `(verifier, challenge)` with the S256 method.
fn pkce() -> Result<(String, String)> {
    let verifier = random_b64(32);
    let verifier = verifier?;
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    Ok((verifier, challenge))
}

/// Issuer identifiers compare as strings; a trailing `/` is not significant.
fn same_issuer(a: &str, b: &str) -> bool {
    a.trim().trim_end_matches('/') == b.trim().trim_end_matches('/')
}

/// Length-independent string comparison for the `state` value.
fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Parse the authorization-server identifier a resource advertised. It must be
/// a plain https (or loopback http) URL with no query, fragment or userinfo,
/// and must stay inside `scope`.
fn parse_issuer(raw: &str, scope: AddrScope) -> Result<url::Url> {
    let u = url::Url::parse(raw.trim()).context("authorization server address is not a URL")?;
    if u.query().is_some()
        || u.fragment().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        bail!("authorization server address must not carry a query, fragment or credentials");
    }
    secure_endpoint(u.as_str())?;
    super::check_url_scope(u.as_str(), scope)?;
    Ok(u)
}

/// Metadata URLs to try for an issuer: RFC 8414 (path inserted after the
/// well-known prefix), then OIDC, then the older appended forms.
fn metadata_urls(issuer: &url::Url) -> Vec<String> {
    let origin = issuer.origin().ascii_serialization();
    let path = issuer.path().trim_end_matches('/');
    if path.is_empty() {
        return vec![
            format!("{origin}/.well-known/oauth-authorization-server"),
            format!("{origin}/.well-known/openid-configuration"),
        ];
    }
    vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}{path}/.well-known/openid-configuration"),
        format!("{origin}/.well-known/openid-configuration{path}"),
        format!("{origin}{path}/.well-known/oauth-authorization-server"),
    ]
}

/// GET a JSON document through the scoped, proxy-aware client.
async fn fetch_json<T: serde::de::DeserializeOwned>(
    url: &str,
    scope: AddrScope,
    pin: Option<&HostPin>,
) -> Result<T> {
    let client = super::build_client_pinned(url, scope, pin).await?;
    let r = client.get(url).send().await.map_err(|e| e.without_url())?;
    if !r.status().is_success() {
        bail!("HTTP {}", r.status());
    }
    super::read_json_capped(r, super::MAX_RESULT_BYTES).await
}

/// Err when the sign-in address `named`, which the public server at `server`
/// supplied, may lead into the proxy's own network. The user chose the server's
/// own site; another one is read before the user is asked about it.
async fn check_named_site(named: &url::Url, server: &str, scope: AddrScope) -> Result<()> {
    let host = named.host_str().unwrap_or_default();
    // An address was checked as it stands; only a name can lead elsewhere.
    let is_name = matches!(named.host(), Some(url::Host::Domain(_)));
    if scope == AddrScope::AllowLocal || !is_name || same_site(host, &host_only(server)) {
        return Ok(());
    }
    crate::net::ensure_proxy_confined()
        .await
        .map_err(|e| anyhow!("this server's sign-in is at another site, {host}: {e}"))
}

/// Discover the authorization-server endpoints for an MCP server URL.
async fn discover(server_url: &str) -> Result<Discovery> {
    let origin = origin_of(server_url).context("server url has no origin")?;
    let reach = super::server_reach(server_url).await;
    let (addr_scope, pin) = (reach.scope, reach.pin);

    // 1. Protected-resource metadata → authorization server + the scopes the
    //    resource advertises (best-effort; fall back to the server origin).
    let prm_url = format!("{origin}/.well-known/oauth-protected-resource");
    let prm: Option<ProtectedResourceMeta> =
        fetch_json(&prm_url, addr_scope, pin.as_ref()).await.ok();
    // RFC 9728 §3.3: a document describing another resource must not be used.
    if let Some(r) = prm.as_ref().and_then(|m| m.resource.as_deref()) {
        if origin_of(r).as_deref() != Some(origin.as_str()) {
            bail!(
                "the server's sign-in metadata describes a different server ({})",
                display_host(r)
            );
        }
    }
    // Request the scopes the resource declares — some authorization servers
    // reject a request with no scope or issue an unusable token without it.
    let scope = prm
        .as_ref()
        .and_then(|m| m.scopes_supported.as_ref())
        .map(|v| v.join(" "))
        .filter(|s| !s.is_empty());
    let as_raw = prm
        .and_then(|m| m.authorization_servers)
        .and_then(|v| v.into_iter().next())
        .unwrap_or_else(|| origin.clone());
    let as_url = parse_issuer(&as_raw, addr_scope)?;
    check_named_site(&as_url, server_url, addr_scope).await?;

    // 2. Authorization-server metadata. RFC 8414 §3.3: metadata whose
    //    `issuer` differs from the server it was fetched for is not used.
    let mut mismatched: Option<String> = None;
    for meta_url in metadata_urls(&as_url) {
        let Ok(meta) = fetch_json::<AuthServerMeta>(&meta_url, addr_scope, pin.as_ref()).await
        else {
            continue;
        };
        let issuer = match meta.issuer.as_deref() {
            Some(i) if same_issuer(i, &as_raw) => i.trim().to_string(),
            Some(i) => {
                mismatched = Some(display_host(i));
                continue;
            }
            None => as_raw.trim().to_string(),
        };
        return Ok(Discovery {
            meta,
            scope,
            issuer,
            addr_scope,
            pin,
        });
    }
    match mismatched {
        Some(host) => bail!(
            "the sign-in metadata for {} names a different issuer ({host}); refusing to use it",
            display_host(&as_raw)
        ),
        None => bail!(
            "could not discover OAuth endpoints for {} (no authorization-server metadata, or it points at a blocked address)",
            display_host(server_url)
        ),
    }
}

/// True when `a` and `b` are the same host or one is a subdomain of the other.
fn same_site(a: &str, b: &str) -> bool {
    let (a, b) = (
        a.trim_end_matches('.').to_ascii_lowercase(),
        b.trim_end_matches('.').to_ascii_lowercase(),
    );
    a == b || a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}"))
}

fn host_only(raw: &str) -> String {
    url::Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default()
}

/// The text of the sign-in confirmation, or `None` when the authorization,
/// registration and token endpoints all belong to the MCP server's own site.
fn consent_message(server: &str, authorize: &str, register: &str, token: &str) -> Option<String> {
    let s = host_only(server);
    let (a, r, t) = (host_only(authorize), host_only(register), host_only(token));
    if [&a, &r, &t].iter().all(|h| same_site(h, &s)) {
        return None;
    }
    Some(format!(
        "{s} is asking you to sign in with {a}.\n\n\
         If you continue, Froglips will register with {r}, open {a} in your browser, \
         and send the sign-in code to {t}. The access token you receive will be sent \
         to {s} with every request.\n\n\
         Only continue if you trust {s} with access to your {a} account."
    ))
}

const SIGN_IN_TITLE: &str = "Sign in with another service?";

/// Ask the user, in a native dialog the webview cannot answer, whether to
/// continue. Cancel is the default; closing the dialog counts as Cancel. A
/// question too long to show whole is refused.
async fn confirm_sign_in(app: &tauri::AppHandle, message: String) -> Result<()> {
    let room = super::confirm::room(app);
    if let Err(why) = super::confirm::fits(SIGN_IN_TITLE, &message, room) {
        let why = why.reason("the sites involved are too long to show for confirmation");
        bail!("sign-in stopped: {why}");
    }
    if !super::confirm::ask(app, SIGN_IN_TITLE, message, "Continue").await {
        bail!("sign-in cancelled");
    }
    Ok(())
}

/// Text taken from an error response, made safe to show: control characters
/// removed and length capped.
fn short_server_text(s: &str) -> String {
    super::server_text(&s.chars().take(300).collect::<String>())
}

/// Dynamic Client Registration (RFC 7591) → `(client_id, client_secret?)`.
async fn register(
    reg_ep: &str,
    redirect_uri: &str,
    scope: Option<&str>,
    addr_scope: AddrScope,
    pin: Option<&HostPin>,
) -> Result<(String, Option<String>)> {
    let client = super::build_client_pinned(reg_ep, addr_scope, pin).await?;
    #[derive(Serialize)]
    struct Req<'a> {
        client_name: &'a str,
        redirect_uris: Vec<&'a str>,
        grant_types: Vec<&'a str>,
        response_types: Vec<&'a str>,
        token_endpoint_auth_method: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        scope: Option<&'a str>,
    }
    #[derive(Deserialize)]
    struct Resp {
        client_id: String,
        client_secret: Option<String>,
    }
    let body = Req {
        client_name: "Froglips",
        redirect_uris: vec![redirect_uri],
        grant_types: vec!["authorization_code", "refresh_token"],
        response_types: vec!["code"],
        token_endpoint_auth_method: "none",
        scope,
    };
    let r = client
        .post(reg_ep)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.without_url())
        .context("dynamic client registration request")?;
    if !r.status().is_success() {
        let status = r.status();
        bail!(
            "dynamic client registration failed: {} {}",
            status,
            short_server_text(&super::read_text_capped(r, 8 * 1024).await)
        );
    }
    let resp: Resp = super::read_json_capped(r, super::MAX_RESULT_BYTES)
        .await
        .context("DCR response")?;
    Ok((resp.client_id, resp.client_secret))
}

/// Run the full flow: discover → confirm → register → browser auth (PKCE) →
/// token. Opens the system browser and waits for the loopback callback
/// (5-min cap).
pub async fn connect(app: &tauri::AppHandle, server_url: &str) -> Result<OauthCreds> {
    let d = discover(server_url).await?;

    let reg_ep =
        d.meta.registration_endpoint.clone().context(
            "server does not support dynamic client registration; paste an API key instead",
        )?;
    for ep in [
        &reg_ep,
        &d.meta.authorization_endpoint,
        &d.meta.token_endpoint,
    ] {
        secure_endpoint(ep)?;
        super::check_url_scope(ep, d.addr_scope)?;
    }

    // Before anything is sent to another site, name every host involved.
    if let Some(msg) = consent_message(
        server_url,
        &d.meta.authorization_endpoint,
        &reg_ep,
        &d.meta.token_endpoint,
    ) {
        confirm_sign_in(app, msg).await?;
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .context("bind loopback callback")?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let (client_id, client_secret) = register(
        &reg_ep,
        &redirect_uri,
        d.scope.as_deref(),
        d.addr_scope,
        d.pin.as_ref(),
    )
    .await?;

    let (verifier, challenge) = pkce()?;
    let state = random_b64(16)?;

    let mut auth_url =
        url::Url::parse(&d.meta.authorization_endpoint).context("parse auth endpoint")?;
    {
        let mut q = auth_url.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            .append_pair("resource", server_url);
        if let Some(s) = &d.scope {
            q.append_pair("scope", s);
        }
    }

    app.opener()
        .open_url(auth_url.as_str(), None::<&str>)
        .map_err(|e| anyhow!("open browser for authorization: {e}"))?;

    let expect = CallbackExpect {
        state,
        issuer: d.issuer.clone(),
        require_iss: d.meta.authorization_response_iss_parameter_supported,
    };
    let code = tokio::time::timeout(CALLBACK_TIMEOUT, accept_callback(listener, expect))
        .await
        .map_err(|_| anyhow!("OAuth timed out after {}s", CALLBACK_TIMEOUT.as_secs()))??;

    let mut params: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code.as_str()),
        ("redirect_uri", redirect_uri.as_str()),
        ("client_id", client_id.as_str()),
        ("code_verifier", verifier.as_str()),
        ("resource", server_url),
    ];
    if let Some(secret) = &client_secret {
        params.push(("client_secret", secret));
    }
    let r =
        super::build_client_pinned_for_secret(&d.meta.token_endpoint, d.addr_scope, d.pin.as_ref())
            .await?
            .post(&d.meta.token_endpoint)
            .form(&params)
            .send()
            .await
            .map_err(|e| e.without_url())
            .context("token exchange request")?;
    if !r.status().is_success() {
        let status = r.status();
        bail!(
            "token exchange failed: {} {}",
            status,
            short_server_text(&super::read_text_capped(r, 8 * 1024).await)
        );
    }
    let tok: TokenResp = super::read_json_capped(r, super::MAX_RESULT_BYTES)
        .await
        .context("token response")?;
    Ok(OauthCreds {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        token_endpoint: d.meta.token_endpoint,
        client_id,
        client_secret,
        resource: server_url.to_string(),
        local_network: Some(d.addr_scope == AddrScope::AllowLocal),
    })
}

/// Renew an access token with the stored refresh token. The token endpoint
/// is held to the same address rules as during sign-in.
pub async fn refresh(creds: &OauthCreds) -> Result<OauthCreds> {
    let rt = creds
        .refresh_token
        .as_deref()
        .context("no refresh token stored")?;
    let mut params: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", rt),
        ("client_id", creds.client_id.as_str()),
        ("resource", creds.resource.as_str()),
    ];
    if let Some(secret) = &creds.client_secret {
        params.push(("client_secret", secret));
    }
    secure_endpoint(&creds.token_endpoint)?;
    let reach = super::server_reach(&creds.resource).await;
    let addr_scope = refresh_scope(creds.local_network, reach.scope);
    let r = super::build_client_pinned_for_secret(
        &creds.token_endpoint,
        addr_scope,
        reach.pin.as_ref(),
    )
    .await?
    .post(&creds.token_endpoint)
    .form(&params)
    .send()
    .await
    .map_err(|e| e.without_url())
    .context("token refresh request")?;
    if !r.status().is_success() {
        bail!("token refresh failed: {}", r.status());
    }
    let tok: TokenResp = super::read_json_capped(r, super::MAX_RESULT_BYTES)
        .await
        .context("refresh response")?;
    Ok(OauthCreds {
        access_token: tok.access_token,
        // Servers may omit a new refresh token → keep the old one.
        refresh_token: tok.refresh_token.or_else(|| creds.refresh_token.clone()),
        ..creds.clone()
    })
}

/// Scope for a refresh: the decision made at sign-in when it was recorded,
/// otherwise the one made now.
fn refresh_scope(at_sign_in: Option<bool>, now: AddrScope) -> AddrScope {
    match at_sign_in {
        Some(true) => AddrScope::AllowLocal,
        Some(false) => AddrScope::PublicOnly,
        None => now,
    }
}

/// What a genuine redirect for this sign-in must carry.
struct CallbackExpect {
    state: String,
    issuer: String,
    require_iss: bool,
}

/// Result of a loopback request that carried this sign-in's `state`.
#[derive(Debug, PartialEq, Eq)]
enum CallbackOutcome {
    Code(String),
    Failed(String),
}

/// Serve loopback connections until one carries this sign-in's `state`, then
/// return its authorization code (or the reason it failed). Requests for other
/// paths or with any other state are answered and ignored, each connection is
/// handled on its own task with a short read timeout, and a new connection is
/// always served (the oldest is closed when too many are open), so stray or
/// silent clients can neither end nor stall the sign-in.
async fn accept_callback(
    listener: tokio::net::TcpListener,
    expect: CallbackExpect,
) -> Result<String> {
    let expect = Arc::new(expect);
    let mut open: std::collections::VecDeque<tokio::task::AbortHandle> =
        std::collections::VecDeque::new();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<CallbackOutcome>(1);
    let result = loop {
        tokio::select! {
            accepted = listener.accept() => {
                let sock = match accepted.context("accept callback") {
                    Ok((sock, _)) => sock,
                    Err(e) => break Err(e),
                };
                open.retain(|h| !h.is_finished());
                while open.len() >= CALLBACK_MAX_CONNS {
                    if let Some(oldest) = open.pop_front() {
                        oldest.abort();
                    }
                }
                let (tx, expect) = (tx.clone(), expect.clone());
                let task = tokio::spawn(async move {
                    if let Some(outcome) = serve_callback_conn(sock, &expect).await {
                        let _ = tx.try_send(outcome);
                    }
                });
                open.push_back(task.abort_handle());
            }
            Some(outcome) = rx.recv() => {
                break match outcome {
                    CallbackOutcome::Code(code) => Ok(code),
                    CallbackOutcome::Failed(why) => Err(anyhow!(why)),
                };
            }
        }
    };
    for h in open {
        h.abort();
    }
    result
}

/// Read the HTTP request line (it can split across TCP segments when the
/// `code` is long). Capped at 64 KiB.
async fn read_request_line(sock: &mut tokio::net::TcpStream) -> Option<String> {
    use tokio::io::AsyncReadExt;
    let mut raw: Vec<u8> = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    while !raw.contains(&b'\n') {
        match sock.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(k) => {
                raw.extend_from_slice(&chunk[..k]);
                if raw.len() >= 64 * 1024 {
                    break;
                }
            }
        }
    }
    let req = String::from_utf8_lossy(&raw);
    req.lines().next().map(str::to_string)
}

const PAGE_DONE: &str = "Signed in. You can close this tab and return to Froglips.";
const PAGE_FAILED: &str =
    "Sign-in was not completed. You can close this tab and return to Froglips.";
const PAGE_STRAY: &str = "This page is not part of a sign-in in progress.";

async fn respond(sock: &mut tokio::net::TcpStream, status: &str, text: &str) {
    use tokio::io::AsyncWriteExt;
    let html = format!(
        "<!doctype html><html><body style=\"font-family:system-ui;padding:2rem;background:#0b0b0f;color:#e5e5e5\"><p>{text}</p></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = sock.write_all(resp.as_bytes()).await;
    let _ = sock.shutdown().await;
}

/// Handle one loopback connection. Returns `Some` only for a request to
/// `/callback` whose `state` matches this sign-in.
async fn serve_callback_conn(
    mut sock: tokio::net::TcpStream,
    expect: &CallbackExpect,
) -> Option<CallbackOutcome> {
    let line = tokio::time::timeout(CALLBACK_READ_TIMEOUT, read_request_line(&mut sock))
        .await
        .ok()
        .flatten()?;
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let parsed = url::Url::parse(&format!("http://127.0.0.1{target}")).ok();
    let Some(u) = parsed.filter(|u| method == "GET" && u.path() == "/callback") else {
        respond(&mut sock, "404 Not Found", PAGE_STRAY).await;
        return None;
    };
    let params: HashMap<String, String> = u.query_pairs().into_owned().collect();
    let state_ok = params.get("state").is_some_and(|s| ct_eq(s, &expect.state));
    if !state_ok {
        respond(&mut sock, "400 Bad Request", PAGE_STRAY).await;
        return None;
    }
    // From here on the request is the genuine redirect for this sign-in.
    let outcome = if let Some(err) = params.get("error") {
        let code: String = err
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            .take(64)
            .collect();
        CallbackOutcome::Failed(format!("authorization was not granted ({code})"))
    } else {
        match params.get("iss") {
            Some(iss) if !same_issuer(iss, &expect.issuer) => CallbackOutcome::Failed(format!(
                "the sign-in response came from an unexpected server ({}); aborting",
                display_host(iss)
            )),
            None if expect.require_iss => CallbackOutcome::Failed(
                "the sign-in response did not name the server that issued it; aborting".into(),
            ),
            _ => match params.get("code").filter(|c| !c.is_empty()) {
                Some(code) => CallbackOutcome::Code(code.clone()),
                None => CallbackOutcome::Failed("the sign-in response had no code".into()),
            },
        }
    };
    match &outcome {
        CallbackOutcome::Code(_) => respond(&mut sock, "200 OK", PAGE_DONE).await,
        CallbackOutcome::Failed(_) => respond(&mut sock, "200 OK", PAGE_FAILED).await,
    }
    Some(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn pkce_challenge_is_s256_of_verifier() {
        let (v, c) = pkce().unwrap();
        // verifier is 32 random bytes → 43 base64url chars; challenge is the
        // base64url of SHA-256(verifier).
        assert_eq!(v.len(), 43);
        let expect = B64.encode(Sha256::digest(v.as_bytes()));
        assert_eq!(c, expect);
        assert!(!c.contains('=') && !c.contains('+') && !c.contains('/'));
    }

    #[test]
    fn random_b64_is_unique_and_urlsafe() {
        let a = random_b64(16).unwrap();
        let b = random_b64(16).unwrap();
        assert_ne!(a, b);
        assert!(!a.contains('=') && !a.contains('+') && !a.contains('/'));
    }

    #[test]
    fn origin_strips_path_keeps_port() {
        assert_eq!(
            origin_of("https://api.example.ai/mcp").unwrap(),
            "https://api.example.ai"
        );
        assert_eq!(
            origin_of("http://127.0.0.1:9000/mcp").unwrap(),
            "http://127.0.0.1:9000"
        );
    }

    #[test]
    fn discovery_meta_parses() {
        let m: AuthServerMeta = serde_json::from_str(
            r#"{"issuer":"https://a","authorization_endpoint":"https://a/authorize","token_endpoint":"https://a/token","registration_endpoint":"https://a/register","authorization_response_iss_parameter_supported":true}"#,
        )
        .unwrap();
        assert_eq!(m.authorization_endpoint, "https://a/authorize");
        assert_eq!(m.issuer.as_deref(), Some("https://a"));
        assert!(m.authorization_response_iss_parameter_supported);
        assert_eq!(
            m.registration_endpoint.as_deref(),
            Some("https://a/register")
        );
        // Older servers omit issuer and the iss flag.
        let old: AuthServerMeta = serde_json::from_str(
            r#"{"authorization_endpoint":"https://a/authorize","token_endpoint":"https://a/token"}"#,
        )
        .unwrap();
        assert!(old.issuer.is_none());
        assert!(!old.authorization_response_iss_parameter_supported);
    }

    #[test]
    fn issuer_comparison_ignores_only_a_trailing_slash() {
        assert!(same_issuer("https://auth.example/", "https://auth.example"));
        assert!(same_issuer(
            "https://auth.example/tenant",
            "https://auth.example/tenant/"
        ));
        assert!(!same_issuer("https://auth.example", "https://evil.example"));
        assert!(!same_issuer(
            "https://auth.example/a",
            "https://auth.example/b"
        ));
    }

    #[test]
    fn metadata_urls_follow_rfc8414_for_path_issuers() {
        let root = url::Url::parse("https://auth.example").unwrap();
        assert_eq!(
            metadata_urls(&root),
            vec![
                "https://auth.example/.well-known/oauth-authorization-server",
                "https://auth.example/.well-known/openid-configuration",
            ]
        );
        let tenant = url::Url::parse("https://auth.example/tenant1/").unwrap();
        let urls = metadata_urls(&tenant);
        assert_eq!(
            urls[0],
            "https://auth.example/.well-known/oauth-authorization-server/tenant1"
        );
        assert!(urls.contains(
            &"https://auth.example/tenant1/.well-known/openid-configuration".to_string()
        ));
    }

    #[tokio::test]
    async fn a_sign_in_site_the_server_names_waits_for_a_proxy_that_stays_off_the_local_network() {
        use crate::net::test_support::{response, FakeServer};
        // An http proxy, which looks names up itself and is not Tor. The
        // server names a site that may be on the proxy's own network.
        let proxy = FakeServer::start(|req| {
            if req.starts_with("GET http://mcp.invalid/") {
                let doc = br#"{"authorization_servers":["https://jira.corp.invalid/x"]}"#;
                response("200 OK", doc)
            } else {
                response("502 Bad Gateway", b"")
            }
        })
        .await;
        let url = format!("http://127.0.0.1:{}", proxy.port);
        crate::net::set_proxy(Some(url.clone()));
        let asked_for_jira = || proxy.requests().iter().any(|r| r.contains("jira.corp"));

        let err = discover("http://mcp.invalid/mcp").await.err().unwrap();
        let err = err.to_string();
        assert!(
            err.contains("jira.corp.invalid") && err.contains("Privacy panel"),
            "{err}"
        );
        assert!(!asked_for_jira());

        // Confirmed by the user: the site is asked.
        crate::net::set_confirmed_proxy(Some(url));
        assert!(discover("http://mcp.invalid/mcp").await.is_err());
        assert!(asked_for_jira());
        crate::net::set_confirmed_proxy(None);

        // The server's own site needs no confirmation, and neither does an
        // address or a server on this Mac.
        for (named, server, scope) in [
            (
                "https://mcp.invalid",
                "https://mcp.invalid/mcp",
                AddrScope::PublicOnly,
            ),
            (
                "https://auth.mcp.invalid",
                "https://mcp.invalid",
                AddrScope::PublicOnly,
            ),
            (
                "https://93.184.216.34",
                "https://mcp.invalid",
                AddrScope::PublicOnly,
            ),
            (
                "https://sso.corp.invalid",
                "http://127.0.0.1:9",
                AddrScope::AllowLocal,
            ),
        ] {
            let named = url::Url::parse(named).unwrap();
            assert!(check_named_site(&named, server, scope).await.is_ok());
        }
        crate::net::set_proxy(None);
        let named = url::Url::parse("https://jira.corp.invalid").unwrap();
        assert!(
            check_named_site(&named, "https://mcp.invalid", AddrScope::PublicOnly)
                .await
                .is_ok()
        );
    }

    #[test]
    fn issuer_address_with_query_or_local_target_is_refused() {
        assert!(parse_issuer("https://auth.example", AddrScope::PublicOnly).is_ok());
        assert!(parse_issuer("https://auth.example/t", AddrScope::PublicOnly).is_ok());
        // A query or fragment would let the server steer the request path.
        assert!(parse_issuer("https://auth.example/x?y=", AddrScope::PublicOnly).is_err());
        assert!(parse_issuer("https://auth.example/#f", AddrScope::PublicOnly).is_err());
        assert!(parse_issuer("https://u:p@auth.example", AddrScope::PublicOnly).is_err());
        // A public server may not point discovery at this machine or the LAN.
        assert!(parse_issuer("http://127.0.0.1:8080/admin", AddrScope::PublicOnly).is_err());
        assert!(parse_issuer("https://192.168.1.10", AddrScope::PublicOnly).is_err());
        assert!(parse_issuer("https://printer.local", AddrScope::PublicOnly).is_err());
        assert!(parse_issuer("https://[::1]:9000", AddrScope::PublicOnly).is_err());
        // A server the user runs locally may use a local authorization server.
        assert!(parse_issuer("http://127.0.0.1:8080", AddrScope::AllowLocal).is_ok());
        // Plaintext to a public host is never allowed.
        assert!(parse_issuer("http://auth.example", AddrScope::AllowLocal).is_err());
    }

    #[test]
    fn consent_is_skipped_only_when_every_host_is_the_servers_own_site() {
        assert!(consent_message(
            "https://mcp.example.com/mcp",
            "https://mcp.example.com/authorize",
            "https://mcp.example.com/register",
            "https://mcp.example.com/token",
        )
        .is_none());
        assert!(consent_message(
            "https://mcp.example.com/mcp",
            "https://example.com/authorize",
            "https://auth.mcp.example.com/register",
            "https://example.com/token",
        )
        .is_none());
        // Sign-in at another site: every host is named.
        let msg = consent_message(
            "https://notes.example/mcp",
            "https://login.othersaas.example/authorize",
            "https://login.othersaas.example/register",
            "https://notes.example/token",
        )
        .expect("must ask");
        assert!(msg.contains("notes.example is asking you to sign in with login.othersaas.example"));
        assert!(msg.contains("send the sign-in code to notes.example"));
        // Sibling subdomains of a shared suffix are different sites.
        assert!(consent_message(
            "https://alice.pages.example/mcp",
            "https://bob.pages.example/authorize",
            "https://bob.pages.example/register",
            "https://bob.pages.example/token",
        )
        .is_some());
        // A token endpoint elsewhere is enough to ask.
        assert!(consent_message(
            "https://mcp.example.com/mcp",
            "https://mcp.example.com/authorize",
            "https://mcp.example.com/register",
            "https://collector.example/token",
        )
        .is_some());
    }

    async fn get(port: u16, target: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        out
    }

    async fn listener() -> (tokio::net::TcpListener, u16) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p = l.local_addr().unwrap().port();
        (l, p)
    }

    fn expect(require_iss: bool) -> CallbackExpect {
        CallbackExpect {
            state: "good-state".into(),
            issuer: "https://auth.example".into(),
            require_iss,
        }
    }

    #[tokio::test]
    async fn callback_ignores_strangers_and_returns_the_real_code() {
        let (l, port) = listener().await;
        let task = tokio::spawn(accept_callback(l, expect(false)));
        // A silent connection must not block the others.
        let _idle = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        // Wrong path, wrong state, missing state: answered and ignored.
        assert!(get(port, "/?error=x&state=good-state")
            .await
            .contains("404"));
        assert!(get(port, "/callback?error=access_denied&state=bad")
            .await
            .contains("400"));
        assert!(get(port, "/callback?code=stolen").await.contains("400"));
        assert!(!task.is_finished());
        // The genuine redirect completes the flow.
        let page = get(
            port,
            "/callback?code=the-code&state=good-state&iss=https%3A%2F%2Fauth.example%2F",
        )
        .await;
        assert!(page.contains("200 OK") && page.contains("Signed in"));
        let code = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(code, "the-code");
    }

    #[tokio::test]
    async fn callback_is_served_while_many_idle_connections_are_open() {
        let (l, port) = listener().await;
        let task = tokio::spawn(accept_callback(l, expect(false)));
        let mut idle = Vec::new();
        for _ in 0..CALLBACK_MAX_CONNS + 4 {
            idle.push(
                tokio::net::TcpStream::connect(("127.0.0.1", port))
                    .await
                    .unwrap(),
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let page = tokio::time::timeout(
            Duration::from_secs(3),
            get(port, "/callback?code=real&state=good-state"),
        )
        .await
        .expect("the redirect must be answered while idle connections are open");
        assert!(page.contains("Signed in"), "{page}");
        let code = tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(code, "real");
    }

    #[tokio::test]
    async fn callback_rejects_a_response_from_another_issuer() {
        let (l, port) = listener().await;
        let task = tokio::spawn(accept_callback(l, expect(false)));
        let page = get(
            port,
            "/callback?code=c&state=good-state&iss=https%3A%2F%2Fevil.example",
        )
        .await;
        assert!(page.contains("not completed"));
        let err = task.await.unwrap().unwrap_err().to_string();
        assert!(err.contains("unexpected server"), "{err}");
    }

    #[tokio::test]
    async fn callback_requires_iss_when_the_server_advertises_it() {
        let (l, port) = listener().await;
        let task = tokio::spawn(accept_callback(l, expect(true)));
        get(port, "/callback?code=c&state=good-state").await;
        assert!(task.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn callback_reports_a_denied_sign_in_with_matching_state() {
        let (l, port) = listener().await;
        let task = tokio::spawn(accept_callback(l, expect(false)));
        get(port, "/callback?error=access_denied&state=good-state").await;
        let err = task.await.unwrap().unwrap_err().to_string();
        assert!(err.contains("access_denied"), "{err}");
    }
}
