import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/tauri-api";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import {
  readCachedConfigs,
  reconcileConfigs,
  persistConfigs,
  startMcpConfig,
  removeMcpConfig,
  saveStartedConfig,
  normalizeServerName,
  isRemoteConfig,
  errorText,
  parseFileVariables,
  variablesInEnvironment,
  environmentNote,
} from "../lib/mcp-servers";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../contexts/SettingsContext";
import { Button, Input, Spinner, Badge } from "./ui";
import { ClaudeSkillsPanel } from "./ClaudeSkillsPanel";
import { EmptyState } from "./EmptyState";
import { Globe, Plug, Star, Check, X } from "lucide-react";
import type {
  McpServerConfig,
  McpServerInfo,
  McpRegistryEntry,
  McpTokenStatus,
} from "../types";
import "../styles/mcp.css";

/* ── MCP Tools hub ──────────────────────────────────────────────────────
 * One surface to browse MCP server registries, install/connect servers
 * (local stdio packages OR remote streamable-HTTP endpoints), and manage the
 * running set (status, tools, start/stop/remove). settings.json is the source
 * of truth for the configured set (see lib/mcp-servers); `localStorage` is a
 * pre-paint index only, shared with the legacy Agent-Settings panel so both
 * surfaces paint the same list immediately. Remote tokens live in the
 * Keychain (Rust side), each bound to the server address it was saved for.
 */

/** Sanitize a registry id into a valid server name. */
function deriveName(id: string): string {
  return normalizeServerName(id.split("/").pop() ?? id);
}

/** Hint shown under the token field about a token saved under this name. */
function tokenHint(st: McpTokenStatus | null): string | null {
  if (!st) return null;
  switch (st.state) {
    case "match":
      return `A token saved for ${st.host ?? "this server"} will be used. Paste a new one to replace it.`;
    case "other":
      return `A token saved under this name belongs to ${st.host ?? "another server"} and will not be sent here.`;
    case "unbound":
      return "A token saved by an older version will not be sent. Paste it again if this server needs one.";
    default:
      return null;
  }
}

/** Map a package entry to a stdio launch command, or null if unsupported. */
function packageLaunch(
  e: McpRegistryEntry,
): { command: string; args: string[] } | null {
  if (!e.package_name) return null;
  const reg = (e.package_registry ?? "").toLowerCase();
  if (reg.includes("npm"))
    return { command: "npx", args: ["-y", e.package_name] };
  if (reg.includes("pypi") || reg.includes("pip"))
    return { command: "uvx", args: [e.package_name] };
  return null;
}

export function McpView() {
  const [tab, setTab] = useState<"installed" | "browse">("installed");
  // Skills front door (product review 2026-06-10, IA #5): the Claude Skills
  // library — a marquee agent capability — was reachable only from inside
  // the metrics Dashboard, where nobody managing agent capabilities would
  // look. Tools view is where MCP servers (the other "things the agent can
  // do" surface) already live, so the modal opens from here too.
  const [skillsOpen, setSkillsOpen] = useState(false);
  // First paint from the pre-paint cache so the Installed list isn't empty for
  // the frame before settings_get resolves; the reconcile effect below then
  // adopts settings.json (the source of truth) as the canonical set.
  const [configs, setConfigs] = useState<McpServerConfig[]>(() =>
    readCachedConfigs(),
  );
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [tools, setTools] = useState<Record<string, string[]>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const removeConfirm = useTwoClickConfirm();
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();

  // Reconcile against the authoritative settings.json once on mount. If
  // settings has servers they win; if it's empty but the cache has a legacy
  // set, adopt and persist it back so nothing is lost on the migration.
  useEffect(() => {
    let cancelled = false;
    void getSettings()
      .then((s) => {
        if (cancelled) return;
        const { configs: reconciled, migrated } = reconcileConfigs(s);
        setConfigs(reconciled);
        if (migrated)
          persistConfigs(reconciled, updateSettings).catch((e) =>
            setErr(`Couldn't save MCP servers: ${errorText(e)}`),
          );
      })
      .catch(() => {
        /* keep the cached list — settings_get unavailable this session */
      });
    return () => {
      cancelled = true;
    };
  }, [getSettings, updateSettings]);

  // Browse state
  const [source, setSource] = useState("official");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<McpRegistryEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  // Soft info banner (e.g. "fell back to PulseMCP") — distinct from the red err.
  const [note, setNote] = useState<string | null>(null);

  // Add form (manual / prefilled)
  const [form, setForm] = useState<{
    open: boolean;
    kind: "stdio" | "remote";
    name: string;
    command: string;
    args: string;
    env: string;
    envFiles: string;
    url: string;
    token: string;
  } | null>(null);

  const statusByName = useMemo(() => {
    const m: Record<string, McpServerInfo> = {};
    for (const s of servers) m[s.name] = s;
    return m;
  }, [servers]);

  // Portal target in the App header — lets the tab bar + "Add manually" share
  // the theme-toggle's row instead of stacking a second bar below it.
  const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null);
  useEffect(
    () => setTopbarSlot(document.getElementById("mcp-topbar-slot")),
    [],
  );

  const refreshing = useRef(false);
  const refresh = useCallback(async () => {
    // Skip if a previous poll is still in flight — with several (or slow /
    // restarting) servers a refresh can exceed the 4s interval and overlap,
    // stacking N+1 IPC calls. Per-server tool fetches run in parallel.
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const raw = await api.mcpListServers();
      const list = Array.isArray(raw) ? raw : [];
      setServers(list);
      const pairs = await Promise.all(
        list.map(async (s) => {
          try {
            const ts = await api.mcpListTools(s.name);
            return [
              s.name,
              Array.isArray(ts) ? ts.map((t) => t.name) : [],
            ] as const;
          } catch {
            return [s.name, [] as string[]] as const; // mid-restart
          }
        }),
      );
      setTools(Object.fromEntries(pairs));
    } catch (e) {
      setErr(String(e));
    } finally {
      refreshing.current = false;
    }
  }, []);

  useEffect(() => {
    refresh();
    // Skip the 4s poll while the tab/window is hidden — no point hitting the
    // MCP servers when nobody's looking. Refresh immediately on regaining
    // visibility so the view is current. (Matches AgentToolbar's pattern.)
    const t = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 4000);
    const onVis = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  const loadBrowse = useCallback((src: string, q: string) => {
    setBrowseLoading(true);
    setNote(null);
    api
      .mcpRegistrySearch(src, q || undefined)
      .then((e) => {
        setEntries(e);
        setErr(null);
      })
      .catch(async (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        // The official registry's /v0/servers route is intermittently slow/
        // hangs server-side — auto-fall back to PulseMCP so the user still gets
        // results instead of an empty error screen.
        if (src === "official") {
          try {
            const pulse = await api.mcpRegistrySearch("pulse", q || undefined);
            setEntries(pulse);
            setErr(null);
            setNote(
              "Official registry didn't respond — showing PulseMCP results.",
            );
            return;
          } catch {
            /* fall through to the original error */
          }
        }
        // Don't leave the previous source's cards showing under an error.
        setEntries([]);
        setErr(
          msg.includes("410")
            ? "PulseMCP is rate-limiting right now — try again in a minute, or use the Official registry."
            : msg,
        );
      })
      .finally(() => setBrowseLoading(false));
  }, []);

  useEffect(() => {
    if (tab !== "browse") return;
    const t = setTimeout(() => loadBrowse(source, query.trim()), 250);
    return () => clearTimeout(t);
  }, [tab, source, query, loadBrowse]);

  // Saved-token hint for the remote form (name + URL decide which applies).
  const [tokenStatus, setTokenStatus] = useState<McpTokenStatus | null>(null);
  const formName = form?.kind === "remote" ? form.name : "";
  const formUrl = form?.kind === "remote" ? form.url.trim() : "";
  useEffect(() => {
    setTokenStatus(null);
    if (!formUrl) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .mcpRemoteTokenStatus(deriveName(formName.trim() || "server"), formUrl)
        .then((st) => {
          if (!cancelled) setTokenStatus(st);
        })
        .catch(() => undefined);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [formName, formUrl]);

  const startConfig = useCallback(
    async (cfg: McpServerConfig) => {
      setBusy(cfg.name);
      setErr(null);
      try {
        // Remote restart: Rust attaches a token only if it was saved for
        // this server's address.
        await startMcpConfig(cfg);
        await refresh();
      } catch (e) {
        setErr(
          `Start '${cfg.name}': ${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const stopServer = useCallback(
    async (name: string) => {
      setBusy(name);
      try {
        await api.mcpStopServer(name);
        await refresh();
      } catch (e) {
        setErr(String(e));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  // Saves first, then stops the server and deletes its stored credentials.
  const removeConfig = useCallback(
    async (cfg: McpServerConfig) => {
      setErr(null);
      try {
        setConfigs(await removeMcpConfig(configs, cfg.name, updateSettings));
      } catch (e) {
        setErr(`Couldn't remove '${cfg.name}': ${errorText(e)}`);
      }
      await refresh();
    },
    [configs, refresh, updateSettings],
  );

  // Add a server from the manual/prefilled form.
  const submitForm = useCallback(async () => {
    if (!form) return;
    const name = deriveName(form.name.trim() || "server");
    if (configs.some((c) => c.name === name)) {
      setErr(`A server named '${name}' already exists.`);
      return;
    }
    setBusy(name);
    setErr(null);
    try {
      let cfg: McpServerConfig;
      if (form.kind === "remote") {
        if (!form.url.trim()) {
          setErr("Remote URL required.");
          setBusy(null);
          return;
        }
        await api.mcpStartRemoteServer(
          name,
          form.url.trim(),
          form.token || undefined,
        );
        cfg = { name, command: "", url: form.url.trim(), enabled: true };
      } else {
        const args = form.args.trim() ? form.args.trim().split(/\s+/) : [];
        let env: Record<string, string> | undefined;
        if (form.env.trim()) {
          try {
            const parsed: unknown = JSON.parse(form.env);
            // L29: JSON.parse happily accepts arrays/scalars/null — verify it's a
            // plain object before forwarding as Record<string,string>, so a
            // pasted `["A","B"]` fails cleanly here instead of confusingly in Rust.
            if (
              typeof parsed !== "object" ||
              parsed === null ||
              Array.isArray(parsed)
            ) {
              setErr("Env must be a JSON object.");
              setBusy(null);
              return;
            }
            env = parsed as Record<string, string>;
          } catch {
            setErr("Env must be a JSON object.");
            setBusy(null);
            return;
          }
        }
        const envFiles = parseFileVariables(form.envFiles);
        await api.mcpStartServer(
          name,
          form.command.trim(),
          args,
          env,
          envFiles,
        );
        cfg = {
          name,
          command: form.command.trim(),
          args,
          env,
          ...(envFiles.length > 0 ? { env_files: envFiles } : {}),
          enabled: true,
        };
      }
      try {
        setConfigs(await saveStartedConfig(configs, cfg, updateSettings));
      } catch (e) {
        setErr(`Couldn't save '${name}', so it was not added: ${errorText(e)}`);
        await refresh();
        return;
      }
      setForm(null);
      await refresh();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  }, [form, configs, refresh, updateSettings]);

  // One-click OAuth: authorize a remote server in the browser — no API key.
  const submitOauth = useCallback(async () => {
    if (!form || form.kind !== "remote") return;
    const name = deriveName(form.name.trim() || "server");
    if (configs.some((c) => c.name === name)) {
      setErr(`A server named '${name}' already exists.`);
      return;
    }
    if (!form.url.trim()) {
      setErr("Remote URL required.");
      return;
    }
    setBusy(name);
    setErr(null);
    try {
      await api.mcpOauthConnect(name, form.url.trim());
      try {
        setConfigs(
          await saveStartedConfig(
            configs,
            { name, command: "", url: form.url.trim(), enabled: true },
            updateSettings,
          ),
        );
      } catch (e) {
        setErr(`Couldn't save '${name}', so it was not added: ${errorText(e)}`);
        await refresh();
        return;
      }
      setForm(null);
      await refresh();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  }, [form, configs, refresh, updateSettings]);

  // One-click add from a registry card.
  const addFromEntry = useCallback((e: McpRegistryEntry) => {
    const name = deriveName(e.id);
    if (e.transport === "remote" && e.remote_url) {
      // Open the form so the user can paste a token if needed.
      setForm({
        open: true,
        kind: "remote",
        name,
        command: "",
        args: "",
        env: "",
        envFiles: "",
        url: e.remote_url,
        token: "",
      });
      setTab("installed");
      return;
    }
    const launch = packageLaunch(e);
    if (!launch) {
      setForm({
        open: true,
        kind: "stdio",
        name,
        command: "",
        args: "",
        env: "",
        envFiles: "",
        url: "",
        token: "",
      });
      setTab("installed");
      setErr(
        "This server has no npm/pypi package — fill the command manually.",
      );
      return;
    }
    setForm({
      open: true,
      kind: "stdio",
      name,
      command: launch.command,
      args: launch.args.join(" "),
      env: "",
      envFiles: "",
      url: "",
      token: "",
    });
    setTab("installed");
  }, []);

  const tabBarInner = (
    <>
      <button
        role="tab"
        aria-selected={tab === "installed"}
        className={`mcp-tab${tab === "installed" ? " sel" : ""}`}
        onClick={() => {
          setErr(null);
          setTab("installed");
        }}
      >
        Installed{configs.length ? ` (${configs.length})` : ""}
      </button>
      <button
        role="tab"
        aria-selected={tab === "browse"}
        className={`mcp-tab${tab === "browse" ? " sel" : ""}`}
        onClick={() => {
          setForm(null);
          setErr(null);
          setTab("browse");
        }}
      >
        Browse
      </button>
      <button
        className="mcp-tab"
        data-testid="mcp-skills-button"
        onClick={() => setSkillsOpen(true)}
      >
        Skills
      </button>
      <div className="mcp-tabspacer" />
      {tab === "installed" && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            setForm({
              open: true,
              kind: "stdio",
              name: "",
              command: "",
              args: "",
              env: "",
              envFiles: "",
              url: "",
              token: "",
            })
          }
        >
          + Add manually
        </Button>
      )}
    </>
  );

  return (
    <div className="mcp-root" data-testid="mcp-view">
      {topbarSlot ? (
        createPortal(
          <div className="mcp-tabs in-topbar" role="tablist">
            {tabBarInner}
          </div>,
          topbarSlot,
        )
      ) : (
        <div className="mcp-tabs" role="tablist">
          {tabBarInner}
        </div>
      )}

      <ClaudeSkillsPanel
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
      />

      {err && (
        <div className="mcp-err" role="alert">
          {err}
          <button
            className="mcp-err-x"
            onClick={() => setErr(null)}
            aria-label="dismiss"
          >
            <X size={16} />
          </button>
        </div>
      )}
      {note && !err && (
        <div className="mcp-note" role="status">
          {note}
          <button
            className="mcp-err-x"
            onClick={() => setNote(null)}
            aria-label="dismiss"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Add / edit form */}
      {tab === "installed" && form?.open && (
        <div className="mcp-form">
          <div className="mcp-form-row">
            <label className="mcp-kind">
              <input
                type="radio"
                checked={form.kind === "stdio"}
                onChange={() => setForm({ ...form, kind: "stdio" })}
              />{" "}
              Local (stdio)
            </label>
            <label className="mcp-kind">
              <input
                type="radio"
                checked={form.kind === "remote"}
                onChange={() => setForm({ ...form, kind: "remote" })}
              />{" "}
              Remote (URL)
            </label>
          </div>
          <Input
            placeholder="name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          {form.kind === "remote" ? (
            <>
              <Input
                placeholder="https://…/mcp endpoint URL"
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
              <Input
                type="password"
                placeholder="bearer token (optional — or use Connect with browser)"
                value={form.token}
                onChange={(e) => setForm({ ...form, token: e.target.value })}
              />
              {tokenHint(tokenStatus) && (
                <div className="mcp-note" role="status">
                  {tokenHint(tokenStatus)}
                </div>
              )}
            </>
          ) : (
            <>
              <Input
                placeholder="command (e.g. npx)"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
              />
              <Input
                placeholder="args (space-separated, e.g. -y @modelcontextprotocol/server-filesystem ~/dir)"
                value={form.args}
                onChange={(e) => setForm({ ...form, args: e.target.value })}
              />
              <Input
                placeholder='env JSON (optional, e.g. {"API_KEY":"…"})'
                value={form.env}
                onChange={(e) => setForm({ ...form, env: e.target.value })}
              />
              <Input
                placeholder="give as files (variable names, e.g. API_KEY: the server gets API_KEY_FILE)"
                aria-label="MCP server variables given as files"
                value={form.envFiles}
                onChange={(e) => setForm({ ...form, envFiles: e.target.value })}
              />
            </>
          )}
          {form.kind === "stdio" && (
            <div className="mcp-warn">
              ⚠ Local servers run as programs with your full user privileges.
              Only add commands you trust. While one runs, other programs you
              run, approved agent commands included, can read its environment
              variables. For a server that reads a NAME_FILE variable, list
              NAME under "give as files": its value is then written to a
              private file agent commands cannot read.
            </div>
          )}
          <div className="mcp-form-actions">
            <Button
              size="sm"
              variant="primary"
              onClick={() => void submitForm()}
              disabled={busy !== null}
            >
              {busy ? <Spinner label="Connecting" /> : "Connect"}
            </Button>
            {form.kind === "remote" && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void submitOauth()}
                disabled={busy !== null}
                title="Authorize in your browser — no API key needed (if the server supports OAuth)"
              >
                {busy ? (
                  <Spinner label="Authorizing" />
                ) : (
                  <>
                    <Globe size={16} /> Connect with browser
                  </>
                )}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setForm(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {tab === "installed" ? (
        <div className="mcp-list">
          {configs.length === 0 && !form && (
            <EmptyState
              icon={<Plug size={24} />}
              heading="No MCP servers yet"
              cta={
                <button className="mcp-link" onClick={() => setTab("browse")}>
                  Browse the registry →
                </button>
              }
            />
          )}
          {configs.map((cfg) => {
            const info = statusByName[cfg.name];
            const status = info?.status ?? "stopped";
            const running = status === "running";
            const toolNames = tools[cfg.name] ?? [];
            return (
              <div className="mcp-item" key={cfg.name}>
                <div className="mcp-item-head">
                  <span className={`mcp-dot ${status}`} />
                  <span className="mcp-item-name">{cfg.name}</span>
                  <Badge tone={isRemoteConfig(cfg) ? "accent" : "neutral"}>
                    {isRemoteConfig(cfg) ? "remote" : "stdio"}
                  </Badge>
                  {running && (
                    <span className="mcp-toolcount">
                      {toolNames.length} tools
                    </span>
                  )}
                  <div className="mcp-tabspacer" />
                  {running ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void stopServer(cfg.name)}
                      disabled={busy === cfg.name}
                    >
                      Stop
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void startConfig(cfg)}
                      disabled={busy === cfg.name}
                      aria-busy={busy === cfg.name}
                    >
                      {busy === cfg.name ? (
                        <Spinner label="Starting" />
                      ) : (
                        "Start"
                      )}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={
                      removeConfirm.armed === cfg.name ? "danger" : "ghost"
                    }
                    disabled={busy === cfg.name}
                    onClick={() =>
                      removeConfirm.request(
                        cfg.name,
                        () => void removeConfig(cfg),
                      )
                    }
                  >
                    {removeConfirm.labelFor(cfg.name, "Remove")}
                  </Button>
                </div>
                <div
                  className="mcp-item-sub"
                  title={
                    cfg.url ?? `${cfg.command} ${(cfg.args ?? []).join(" ")}`
                  }
                >
                  {cfg.url ?? `${cfg.command} ${(cfg.args ?? []).join(" ")}`}
                </div>
                {variablesInEnvironment(cfg).length > 0 && (
                  <div className="mcp-note" role="note">
                    ⚠ {environmentNote(variablesInEnvironment(cfg))}
                  </div>
                )}
                {info?.last_error && (
                  <div className="mcp-item-err">{info.last_error}</div>
                )}
                {running && toolNames.length > 0 && (
                  <div className="mcp-toolchips">
                    {toolNames.slice(0, 12).map((t) => (
                      <span className="mcp-toolchip" key={t}>
                        {t}
                      </span>
                    ))}
                    {toolNames.length > 12 && (
                      <span className="mcp-toolchip">
                        +{toolNames.length - 12}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mcp-browse">
          <div className="mcp-browse-bar">
            <div className="mcp-src">
              {["official", "pulse"].map((s) => (
                <button
                  key={s}
                  className={`mcp-srcbtn${source === s ? " sel" : ""}`}
                  onClick={() => setSource(s)}
                >
                  {s === "official" ? "Official registry" : "PulseMCP"}
                </button>
              ))}
            </div>
            <Input
              placeholder="Search MCP servers…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {browseLoading && entries.length === 0 ? (
            <div
              className="skeleton-list"
              aria-busy="true"
              aria-label="Loading registry"
            >
              <div className="skeleton-row" />
              <div className="skeleton-row" />
              <div className="skeleton-row" />
              <div className="skeleton-row" />
            </div>
          ) : (
            <div className="mcp-cards">
              {entries.slice(0, 60).map((e) => {
                const installed = configs.some(
                  (c) => c.name === deriveName(e.id),
                );
                const launch =
                  e.transport === "package" ? packageLaunch(e) : null;
                const canAdd = e.transport === "remote" || launch !== null;
                return (
                  <div className="mcp-card" key={`${e.source}:${e.id}`}>
                    <div className="mcp-card-head">
                      <span className="mcp-card-name" title={e.id}>
                        {e.title || e.name}
                      </span>
                      <Badge
                        tone={
                          e.transport === "remote"
                            ? "accent"
                            : e.transport === "package"
                              ? "neutral"
                              : "warn"
                        }
                      >
                        {e.transport}
                      </Badge>
                    </div>
                    <div className="mcp-card-desc">{e.description}</div>
                    <div className="mcp-card-foot">
                      <span className="mcp-card-meta">
                        {e.stars != null && (
                          <span title="GitHub stars">
                            <Star size={12} /> {e.stars}
                          </span>
                        )}
                        {e.package_registry && (
                          <span className="mcp-card-pkg">
                            {e.package_registry}
                          </span>
                        )}
                      </span>
                      {installed ? (
                        <Button size="sm" variant="ghost" disabled>
                          Added <Check size={14} />
                        </Button>
                      ) : canAdd ? (
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => addFromEntry(e)}
                        >
                          Add
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            e.homepage && void api.openExternal(e.homepage)
                          }
                          disabled={!e.homepage}
                        >
                          Open ↗
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
              {!browseLoading && entries.length === 0 && (
                <div className="mcp-empty">No servers found.</div>
              )}
              {entries.length > 60 && (
                <div className="mcp-empty">
                  Showing 60 of {entries.length} — refine your search to narrow.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
