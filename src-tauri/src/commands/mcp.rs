//! Model Context Protocol server management commands.

use crate::{
    approval,
    commands::agent::{binding_for, verify_bound, ApprovalPayload},
    mcp,
};

#[tauri::command]
pub async fn mcp_start_server(
    app: tauri::AppHandle,
    name: String,
    command: String,
    args: Option<Vec<String>>,
    env: Option<std::collections::HashMap<String, String>>,
    env_files: Option<Vec<String>>,
    approval: String,
) -> Result<Vec<mcp::ToolDescriptor>, String> {
    // Approval gate (sec review S-C1): spawning an MCP server is arbitrary
    // process execution under the user's session — `command`, `args`, and
    // `env` are all caller-supplied. Without this gate, a compromised
    // renderer (or any path that reaches the IPC) gains user-level RCE.
    //
    // The token is bound to a SHA-256 of (command + args + env keys) so a
    // token approved for one MCP binary cannot be reused to spawn a different
    // one within the 60s TTL. The webview mints it, so the native
    // confirmation below is what binds the launch, variable values included.
    let args_vec = args.unwrap_or_default();
    let env_map = env.unwrap_or_default();
    let Some(expected) = mcp::launch_binding(&command, &args_vec, Some(&env_map)) else {
        return Err("internal: mcp_start_server binding missing".into());
    };
    if !approval::consume_with_binding("mcp_start_server", &approval, &expected) {
        return Err("tool approval required or expired".into());
    }
    // The approval token comes from the webview, which can also save a server
    // for the next launch. So the first run of each exact launch, with every
    // variable value it gets (and, with the anonymizing proxy on, running it
    // under the proxy), is confirmed in a native dialog the webview cannot
    // answer. The recorded confirmation is what lets the launch-time
    // autostart start it later. What runs is exactly what was confirmed.
    crate::net::check_not_held().map_err(|e| format!("'{name}' was not started: {e}"))?;
    mcp::validate_name(&name).map_err(|e| format!("{e:#}"))?;
    let files = env_files.unwrap_or_default();
    let launch = mcp::LocalLaunch::resolve(&name, command, args_vec, Some(env_map), files)
        .map_err(|e| format!("'{name}' was not started: {e}"))?;
    mcp::confirm_local_start(&app, &name, &launch).await?;
    mcp::start_launch(name, launch)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mcp_stop_server(name: String) -> Result<(), String> {
    mcp::stop_server(&name).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn mcp_list_servers() -> Vec<mcp::ServerInfo> {
    mcp::list_servers()
}

#[tauri::command]
pub fn mcp_list_tools(name: String) -> Result<Vec<mcp::ToolDescriptor>, String> {
    mcp::list_tools(&name).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mcp_call_tool(
    server: String,
    tool: String,
    args: Option<serde_json::Value>,
    approval: String,
) -> Result<String, String> {
    // Approval gate (sec audit C2, 2026-05-26): MCP-provided tools are
    // out-of-process and can do anything their server permits — filesystem,
    // shell, network, etc. The agent-loop runner shows a confirmation modal
    // before every MCP tool call, but without a Rust-side gate a compromised
    // renderer could invoke this IPC directly and skip the modal. Token is
    // bound to (server, tool) so a token approved for `fs__read_file` can't
    // be silently replayed against `fs__delete_file` on the same server.
    verify_bound(
        "mcp_call_tool",
        &approval,
        ApprovalPayload {
            mcp_server: Some(server.clone()),
            mcp_tool: Some(tool.clone()),
            ..Default::default()
        },
    )?;
    let args = args.unwrap_or(serde_json::json!({}));
    mcp::call_tool(&server, &tool, args)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mcp_server_stderr(name: String) -> Option<String> {
    mcp::server_stderr(&name).await
}

/// A running server's full tool list (descriptions and schemas) and whether
/// it is the list the user accepted, for review in Skills & Tools.
#[tauri::command]
pub fn mcp_review_tools(name: String) -> Result<mcp::ToolReview, String> {
    mcp::review_tools(&name).map_err(|e| format!("{e:#}"))
}

/// Accept the reviewed tool list (`hash` from `mcp_review_tools`), turning a
/// changed server's tools back on.
#[tauri::command]
pub fn mcp_accept_tools(name: String, hash: String) -> Result<(), String> {
    mcp::accept_tools(&name, &hash).map_err(|e| format!("{e:#}"))
}

/// Connect a remote (streamable-HTTP) MCP server. Approval reuses the
/// `mcp_start_server` binding with the endpoint URL standing in for the
/// command — connecting an MCP server and handing it a token still warrants
/// explicit approval, even though no local process is spawned. A pasted token
/// is saved in the Keychain (bound to the URL's origin) only after the
/// connection succeeds; with `token: None` a token saved for that same origin
/// is used, never one saved for a different server (see `mcp::credentials`).
#[tauri::command]
pub async fn mcp_start_remote_server(
    app: tauri::AppHandle,
    name: String,
    url: String,
    token: Option<String>,
    approval: String,
) -> Result<Vec<mcp::ToolDescriptor>, String> {
    mcp::validate_name(&name).map_err(|e| format!("{e:#}"))?;
    consume_remote_approval(&url, &approval)?;
    // First connect to this exact address: confirmed natively (see above).
    mcp::confirm_remote(&app, &name, &url).await?;
    mcp::connect_remote(name, url, token)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Remote-server approval: the `mcp_start_server` binding with the endpoint
/// URL as the command and no args/env.
fn consume_remote_approval(url: &str, approval: &str) -> Result<(), String> {
    let payload = ApprovalPayload {
        mcp_command: Some(url.to_string()),
        mcp_args: Some(Vec::new()),
        mcp_env_keys: Some(Vec::new()),
        ..Default::default()
    };
    let Some(expected) = binding_for("mcp_start_server", &payload) else {
        return Err("internal: remote MCP approval binding missing".into());
    };
    if !approval::consume_with_binding("mcp_start_server", approval, &expected) {
        return Err("tool approval required or expired".into());
    }
    Ok(())
}

/// What a saved token for `name` would do when connecting to `url`: none
/// saved, saved for this server, saved for another server, or saved without a
/// server address (older format, not used).
#[tauri::command]
pub fn mcp_remote_token_status(name: String, url: String) -> mcp::credentials::TokenStatus {
    mcp::credentials::token_status(&name, &url)
}

/// Remove a server: stop it if running and delete every stored credential.
/// The only removal path, shared by every settings surface.
#[tauri::command]
pub async fn mcp_remove_server(name: String) -> Result<(), String> {
    mcp::remove_server(&name)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// One-click OAuth connect for a remote MCP server: run the browser auth flow
/// (discover → confirm → register → PKCE → token), start the server, then
/// persist the grant bound to the server's origin. Same approval gate as
/// `mcp_start_remote_server` (consumed up front, before the browser wait).
#[tauri::command]
pub async fn mcp_oauth_connect(
    app: tauri::AppHandle,
    name: String,
    url: String,
    approval: String,
) -> Result<Vec<mcp::ToolDescriptor>, String> {
    mcp::validate_name(&name).map_err(|e| format!("{e:#}"))?;
    consume_remote_approval(&url, &approval)?;
    mcp::confirm_remote(&app, &name, &url).await?;

    let creds = mcp::oauth::connect(&app, &url)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let tools = mcp::start_remote_server(name.clone(), url, Some(creds.access_token.clone()))
        .await
        .map_err(|e| format!("{e:#}"))?;
    if !mcp::credentials::store_oauth(&name, &creds) {
        crate::diagnostics::warn_with(
            "mcp",
            &format!("could not save the sign-in for '{name}'"),
            serde_json::json!({ "server": name }),
        );
    }
    Ok(tools)
}

// L5: the renderer-callable `mcp_oauth_refresh` command was removed — it had no
// approval-token gate (unlike every other server/credential MCP command) and no
// frontend caller. Token refresh is handled internally by `try_oauth_refresh`
// on a 401 (mcp/mod.rs), which also updates the live transport bearer.

/// A normalized MCP registry listing (from the official registry or PulseMCP).
#[derive(serde::Serialize, Clone)]
pub struct McpRegistryEntry {
    pub id: String,
    pub name: String,
    pub title: String,
    pub description: String,
    /// "remote" (has an http endpoint) | "package" (npm/pypi → stdio) | "unknown".
    pub transport: String,
    pub remote_url: Option<String>,
    pub package_registry: Option<String>,
    pub package_name: Option<String>,
    pub stars: Option<u64>,
    pub homepage: Option<String>,
    pub source: String,
}

/// The official registry's host; its client is redirected only there.
const OFFICIAL_REGISTRY_HOST: &str = "registry.modelcontextprotocol.io";
/// PulseMCP's API host; its client is redirected only there.
const PULSE_HOST: &str = "api.pulsemcp.com";

fn registry_client() -> Result<reqwest::Client, String> {
    crate::net::client_builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(crate::net::redirects_within(|h| {
            h == OFFICIAL_REGISTRY_HOST
        }))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// In-memory cache of the full (unfiltered, deduped) listing per source. The
/// Browse UI refetches on every tab switch / search keystroke; without this
/// the proxy hammers the upstreams and PulseMCP's edge starts answering `410`
/// (its rate-limit response). A short TTL keeps the catalogue fresh enough.
/// Cache map: source key → (inserted-at, full listing). Aliased so the static
/// below isn't a clippy `type_complexity` violation.
type RegistryCacheMap =
    std::collections::HashMap<String, (std::time::Instant, Vec<McpRegistryEntry>)>;
static REGISTRY_CACHE: once_cell::sync::Lazy<std::sync::Mutex<RegistryCacheMap>> =
    once_cell::sync::Lazy::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
const REGISTRY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// Hard byte cap on a registry response body (fix: perf/low). Both upstreams are
/// hardcoded so this is not attacker-controlled, but `.json()` buffers the whole
/// body first; cap it so a compromised/misbehaving upstream (or a MITM) can't
/// force an unbounded allocation, matching the rest of the codebase's discipline.
/// Official `/v0/servers?limit=30` and PulseMCP `count_per_page=100` are both far
/// under this.
const REGISTRY_BODY_CAP: usize = 4 * 1024 * 1024;

/// Browse MCP server registries. `source` = "official" (the canonical
/// modelcontextprotocol.io registry) or "pulse" (PulseMCP). `query` filters
/// over name/description. Proxied through Rust (no CORS / keeps the call
/// uniform) and cached per source so rapid UI refetches don't hit the network.
#[tauri::command]
pub async fn mcp_registry_search(
    source: Option<String>,
    query: Option<String>,
) -> Result<Vec<McpRegistryEntry>, String> {
    let source = source.as_deref().unwrap_or("official").to_string();
    if !matches!(source.as_str(), "official" | "pulse") {
        return Err(format!("unknown registry source: {source}"));
    }
    let q = query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    // Serve the full list from cache when fresh (lock released before await).
    // The cache is a pure perf optimization (fix: bug/low) — recover a poisoned
    // guard with `into_inner()` rather than `.unwrap()` so a panic-while-held
    // elsewhere can't brick this command for the rest of the process lifetime.
    let cached = {
        let guard = REGISTRY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(&source)
            .filter(|(t, _)| t.elapsed() < REGISTRY_CACHE_TTL)
            .map(|(_, v)| v.clone())
    };

    let full = if let Some(v) = cached {
        v
    } else {
        let mut v = if source == "pulse" {
            fetch_pulse().await?
        } else {
            fetch_official(&registry_client()?).await?
        };
        // The official registry lists one row per published version — collapse
        // to the first occurrence of each server id.
        let mut seen = std::collections::HashSet::new();
        v.retain(|e| seen.insert(e.id.clone()));
        REGISTRY_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(source.clone(), (std::time::Instant::now(), v.clone()));
        v
    };

    let out = match &q {
        Some(q) => full
            .into_iter()
            .filter(|e| {
                format!("{} {} {}", e.name, e.title, e.description)
                    .to_lowercase()
                    .contains(q)
            })
            .collect(),
        None => full,
    };
    Ok(out)
}

async fn fetch_official(client: &reqwest::Client) -> Result<Vec<McpRegistryEntry>, String> {
    // Smaller page than PulseMCP's: the official registry's `/v0/servers` route
    // has been observed to hang on large `limit` values (server-side). 30 keeps
    // the response light; the frontend falls back to PulseMCP if this still
    // fails.
    let resp = client
        .get(format!(
            "https://{OFFICIAL_REGISTRY_HOST}/v0/servers?limit=30"
        ))
        .send()
        .await
        .map_err(|e| format!("registry request failed: {e}"))?;
    // Cap the buffered body (fix: perf/low) — `.json()` buffers the whole
    // response first; stream with a hard cap instead.
    let v: serde_json::Value = mcp::read_json_capped(resp, REGISTRY_BODY_CAP)
        .await
        .map_err(|e| format!("registry bad JSON: {e}"))?;

    let mut out = Vec::new();
    for item in v["servers"].as_array().cloned().unwrap_or_default() {
        // Newer payloads nest under `server`; older are flat.
        let s = if item.get("server").is_some() {
            item["server"].clone()
        } else {
            item.clone()
        };
        let name = s["name"].as_str().unwrap_or_default().to_string();
        if name.is_empty() {
            continue;
        }
        let remote_url = s["remotes"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|r| r["url"].as_str())
            .map(str::to_string);
        let pkg = s["packages"].as_array().and_then(|a| a.first()).cloned();
        let package_registry = pkg.as_ref().and_then(|p| {
            p["registry_type"]
                .as_str()
                .or_else(|| p["registry_name"].as_str())
                .map(str::to_string)
        });
        let package_name = pkg.as_ref().and_then(|p| {
            p["identifier"]
                .as_str()
                .or_else(|| p["name"].as_str())
                .map(str::to_string)
        });
        let transport = if remote_url.is_some() {
            "remote"
        } else if package_name.is_some() {
            "package"
        } else {
            "unknown"
        };
        out.push(McpRegistryEntry {
            id: name.clone(),
            title: s["title"].as_str().unwrap_or(&name).to_string(),
            name,
            description: s["description"].as_str().unwrap_or_default().to_string(),
            transport: transport.to_string(),
            remote_url,
            package_registry,
            package_name,
            stars: None,
            homepage: s["repository"]["url"].as_str().map(str::to_string),
            source: "official".to_string(),
        });
    }
    Ok(out)
}

fn pulse_client(user_agent: &str) -> Result<reqwest::Client, String> {
    crate::net::client_builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent(user_agent)
        .no_brotli()
        .no_deflate()
        .redirect(crate::net::redirects_within(|h| h == PULSE_HOST))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

async fn fetch_pulse() -> Result<Vec<McpRegistryEntry>, String> {
    // PulseMCP's edge throttles with HTTP 410 ("Gone") and is picky about the
    // request shape: a plain/automation-looking request (no Accept-Encoding,
    // or the `gzip, br, deflate` combo reqwest sends by default) gets 410,
    // while a browser-like request (real UA + `Accept-Encoding: gzip`) gets
    // 200. Keep gzip enabled so reqwest decompresses the body; disable
    // brotli/deflate so we advertise only `gzip`.
    const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
        AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
    let client = pulse_client(BROWSER_UA)?;

    // The 410 throttle is intermittent — retry a couple of times with backoff.
    let url = format!("https://{PULSE_HOST}/v0beta/servers?count_per_page=100");
    let mut last = String::from("PulseMCP request failed");
    let mut resp_ok = None;
    for attempt in 0..3 {
        match client
            .get(&url)
            .header(reqwest::header::ACCEPT, "application/json")
            .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                resp_ok = Some(r);
                break;
            }
            Ok(r) => last = format!("PulseMCP returned HTTP {}", r.status()),
            Err(e) => last = format!("PulseMCP request failed: {e}"),
        }
        if attempt < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(500 * (attempt as u64 + 1))).await;
        }
    }
    let resp = resp_ok.ok_or(last)?;
    // Cap the buffered body (fix: perf/low) — see fetch_official.
    let v: serde_json::Value = mcp::read_json_capped(resp, REGISTRY_BODY_CAP)
        .await
        .map_err(|e| format!("PulseMCP bad JSON: {e}"))?;

    let mut out = Vec::new();
    for s in v["servers"].as_array().cloned().unwrap_or_default() {
        let name = s["name"].as_str().unwrap_or_default().to_string();
        if name.is_empty() {
            continue;
        }
        let package_name = s["package_name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let package_registry = s["package_registry"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let remote_url = s["remote_url"].as_str().map(str::to_string);
        let transport = if remote_url.is_some() {
            "remote"
        } else if package_name.is_some() {
            "package"
        } else {
            "unknown"
        };
        out.push(McpRegistryEntry {
            id: name.clone(),
            title: name.clone(),
            name,
            description: s["short_description"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            transport: transport.to_string(),
            remote_url,
            package_registry,
            package_name,
            stars: s["github_stars"].as_u64(),
            homepage: s["external_url"]
                .as_str()
                .or_else(|| s["source_code_url"].as_str())
                .or_else(|| s["url"].as_str()) // PulseMCP listing page (always present)
                .map(str::to_string),
            source: "pulse".to_string(),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The registry clients follow a redirect only to their own registry,
    /// never to another server, here one on this Mac.
    #[tokio::test]
    async fn registry_clients_are_redirected_only_to_their_registry() {
        use crate::net::test_support::{response, FakeServer};
        let target = FakeServer::start(|_| response("200 OK", b"[]")).await;
        let to = format!("http://127.0.0.1:{}/servers", target.port);
        let origin =
            FakeServer::start(move |_| response(&format!("302 Found\r\nLocation: {to}"), b""))
                .await;
        let start = format!("http://127.0.0.1:{}/v0/servers", origin.port);
        for client in [registry_client().unwrap(), pulse_client("test").unwrap()] {
            assert!(client.get(&start).send().await.is_err());
        }
        assert!(target.requests().is_empty());
    }
}
