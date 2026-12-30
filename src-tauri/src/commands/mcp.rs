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
#[tauri::command(async)]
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

/// One server of the MCP registry, as the Browse tab shows it.
#[derive(serde::Serialize, Clone, Debug)]
pub struct McpRegistryEntry {
    pub id: String,
    pub title: String,
    pub description: String,
    /// "remote" (has an http endpoint) | "package" (npm/pypi → stdio) | "unknown".
    pub transport: String,
    pub remote_url: Option<String>,
    pub package_registry: Option<String>,
    pub package_name: Option<String>,
    /// Arguments the package cannot start without, `<name>` where the user has
    /// to put a value.
    pub package_args: Vec<String>,
    /// Environment variables the package cannot start without.
    pub env_required: Vec<String>,
    pub homepage: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct McpRegistryPage {
    pub servers: Vec<McpRegistryEntry>,
    /// Pass back to get the servers after these; none at the end.
    pub next: Option<String>,
}

const REGISTRY_URL: &str = "https://registry.modelcontextprotocol.io/v0/servers";
/// The registry's host; its client is redirected only there.
const REGISTRY_HOST: &str = "registry.modelcontextprotocol.io";
const REGISTRY_PAGE: usize = 60;
const REGISTRY_BODY_CAP: usize = 4 * 1024 * 1024;

fn registry_client() -> Result<reqwest::Client, String> {
    crate::net::client_builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(crate::net::redirects_within(|h| h == REGISTRY_HOST))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Search the official MCP registry. The registry does the searching, so every
/// listed server can be found; each is given in its latest version.
#[tauri::command]
pub async fn mcp_registry_search(
    query: Option<String>,
    cursor: Option<String>,
) -> Result<McpRegistryPage, String> {
    let mut url = url::Url::parse(REGISTRY_URL).map_err(|e| e.to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("version", "latest");
        q.append_pair("limit", &REGISTRY_PAGE.to_string());
        for (key, value) in [("search", &query), ("cursor", &cursor)] {
            if let Some(v) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                q.append_pair(key, v);
            }
        }
    }
    let resp = registry_client()?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("The MCP registry could not be reached: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("The MCP registry answered {}", resp.status()));
    }
    let v = mcp::read_json_capped(resp, REGISTRY_BODY_CAP)
        .await
        .map_err(|e| format!("The MCP registry sent an unreadable answer: {e}"))?;
    Ok(registry_page(&v))
}

fn registry_page(v: &serde_json::Value) -> McpRegistryPage {
    let mut seen = std::collections::HashSet::new();
    let servers = v["servers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| registry_entry(row.get("server").unwrap_or(row)))
        .filter(|e| seen.insert(e.id.clone()))
        .collect();
    let next = v["metadata"]["nextCursor"].as_str();
    McpRegistryPage {
        servers,
        next: next.filter(|c| !c.is_empty()).map(str::to_string),
    }
}

/// The text at the first of `keys` that has one: older entries use snake_case.
fn text_at(v: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| v[*k].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn registry_entry(s: &serde_json::Value) -> Option<McpRegistryEntry> {
    let id = text_at(s, &["name"])?;
    let list = |key: &str| s[key].as_array().cloned().unwrap_or_default();
    let remotes = list("remotes");
    // Only streamable HTTP: the app can't talk to the older SSE transport.
    let remote_url = remotes
        .iter()
        .find(|r| r["type"] == "streamable-http")
        .and_then(|r| text_at(r, &["url"]));
    let kind = |p: &serde_json::Value| text_at(p, &["registryType", "registry_type"]);
    let packages = list("packages");
    // One this app can start: npx or uvx, talking over stdio.
    let pkg = packages
        .iter()
        .find(|p| {
            matches!(kind(p).as_deref(), Some("npm" | "pypi"))
                && p["transport"]["type"].as_str().unwrap_or("stdio") == "stdio"
        })
        .or(packages.first());
    let required = |key: &str| -> Vec<serde_json::Value> {
        pkg.and_then(|p| p[key].as_array())
            .into_iter()
            .flatten()
            .filter(|a| a["isRequired"] == true)
            .cloned()
            .collect()
    };
    let mut package_args = Vec::new();
    for a in required("packageArguments") {
        if a["type"] == "named" {
            package_args.extend(text_at(&a, &["name"]));
        }
        package_args.push(text_at(&a, &["value", "default"]).unwrap_or_else(|| {
            let hint = text_at(&a, &["valueHint", "name"]).unwrap_or_else(|| "value".into());
            format!("<{}>", hint.trim_start_matches('-').replace(' ', "-"))
        }));
    }
    let package_name = pkg.and_then(|p| text_at(p, &["identifier"]));
    let transport = match (&remote_url, &package_name) {
        (Some(_), _) => "remote",
        (None, Some(_)) => "package",
        _ => "unknown",
    };
    Some(McpRegistryEntry {
        title: text_at(s, &["title"]).unwrap_or_else(|| id.clone()),
        description: text_at(s, &["description"]).unwrap_or_default(),
        transport: transport.into(),
        remote_url,
        package_registry: pkg.and_then(kind),
        package_name,
        package_args,
        env_required: required("environmentVariables")
            .iter()
            .filter_map(|v| text_at(v, &["name"]))
            .collect(),
        homepage: text_at(&s["repository"], &["url"]).or_else(|| text_at(s, &["websiteUrl"])),
        id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_registry_page_keeps_what_is_needed_to_start_each_server() {
        let page = registry_page(&json!({
            "servers": [
                {"server": {"name": "a/files", "title": "Files", "packages": [
                    {"registryType": "oci", "identifier": "a/files:1"},
                    {"registryType": "npm", "identifier": "files-mcp",
                     "transport": {"type": "stdio"},
                     "packageArguments": [
                        {"type": "positional", "valueHint": "folder path", "isRequired": true},
                        {"type": "named", "name": "--mode", "default": "ro", "isRequired": true},
                        {"type": "named", "name": "--extra"}],
                     "environmentVariables": [
                        {"name": "KEY", "isRequired": true}, {"name": "DEBUG"}]}]}},
                {"server": {"name": "b/web", "remotes": [
                    {"type": "sse", "url": "https://b/sse"},
                    {"type": "streamable-http", "url": "https://b/mcp"}]}},
                {"server": {"name": "b/web"}},
                {"name": "c/old", "packages": [{"registry_type": "pypi", "identifier": "c"}]},
                {"server": {"description": "no name"}}],
            "metadata": {"nextCursor": "c/old:1"}
        }));
        assert_eq!(page.next.as_deref(), Some("c/old:1"));
        let ids: Vec<_> = page.servers.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["a/files", "b/web", "c/old"]);
        let [files, web, old] = &page.servers[..] else {
            panic!("three servers")
        };
        assert_eq!(files.package_registry.as_deref(), Some("npm"));
        assert_eq!(files.package_name.as_deref(), Some("files-mcp"));
        assert_eq!(files.package_args, ["<folder-path>", "--mode", "ro"]);
        assert_eq!(files.env_required, ["KEY"]);
        assert_eq!(web.transport, "remote");
        assert_eq!(web.remote_url.as_deref(), Some("https://b/mcp"));
        assert_eq!(old.transport, "package");
        assert_eq!(old.title, "c/old");
        assert!(registry_page(&json!({"servers": [], "metadata": {}}))
            .next
            .is_none());
    }

    #[tokio::test]
    #[ignore = "asks the public registry"]
    async fn the_live_registry_finds_servers_by_name() {
        let first = mcp_registry_search(Some("filesystem".into()), None)
            .await
            .unwrap();
        assert!(first.servers.iter().any(|e| e.package_registry.is_some()));
        let all = mcp_registry_search(None, None).await.unwrap();
        let more = mcp_registry_search(None, all.next.clone()).await.unwrap();
        assert_eq!(all.servers.len(), REGISTRY_PAGE);
        assert!(more
            .servers
            .iter()
            .all(|e| all.servers.iter().all(|a| a.id != e.id)));
    }

    #[test]
    fn an_sse_only_remote_leaves_the_package_to_use() {
        let e = registry_entry(&serde_json::json!({
            "name": "io.example/server",
            "remotes": [{ "type": "sse", "url": "https://example.com/sse" }],
            "packages": [{ "registryType": "npm", "identifier": "example-server" }],
        }))
        .unwrap();
        assert_eq!(e.transport, "package");
        assert_eq!(e.remote_url, None);
    }

    /// The registry client follows a redirect only to the registry, never to
    /// another server, here one on this Mac.
    #[tokio::test]
    async fn the_registry_client_is_redirected_only_to_the_registry() {
        use crate::net::test_support::{response, FakeServer};
        let target = FakeServer::start(|_| response("200 OK", b"[]")).await;
        let to = format!("http://127.0.0.1:{}/servers", target.port);
        let origin =
            FakeServer::start(move |_| response(&format!("302 Found\r\nLocation: {to}"), b""))
                .await;
        let start = format!("http://127.0.0.1:{}/v0/servers", origin.port);
        assert!(registry_client().unwrap().get(&start).send().await.is_err());
        assert!(target.requests().is_empty());
        let host = url::Url::parse(REGISTRY_URL).unwrap();
        assert_eq!(host.host_str(), Some(REGISTRY_HOST));
    }
}
