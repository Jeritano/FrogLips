import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  quoteArg,
  splitArgs,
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
import { Globe, Plug, Check, X } from "lucide-react";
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

/** The command that starts a package entry, or null if this app cannot. */
function packageLaunch(
  e: McpRegistryEntry,
): { command: string; args: string[] } | null {
  if (!e.package_name) return null;
  switch (e.package_registry) {
    case "npm":
      return {
        command: "npx",
        args: ["-y", e.package_name, ...e.package_args],
      };
    case "pypi":
      return { command: "uvx", args: [e.package_name, ...e.package_args] };
    default:
      return null;
  }
}

/** True when `c` is the server this registry entry would add. The name alone
 *  does not say: different entries often end in the same word. */
function isEntryConfig(c: McpServerConfig, e: McpRegistryEntry): boolean {
  if (e.transport === "remote") return !!e.remote_url && c.url === e.remote_url;
  const launch = packageLaunch(e);
  return (
    !!launch &&
    !c.url &&
    c.command === launch.command &&
    (c.args ?? []).includes(e.package_name!)
  );
}

/** What the user has to fill in before a package can start, if anything. */
function stillNeeded(e: McpRegistryEntry): string | null {
  const values = e.package_args.filter((a) => a.startsWith("<"));
  const needs = [
    values.length > 0 && `a value for ${values.join(", ")} in the arguments`,
    e.env_required.length > 0 && `${e.env_required.join(", ")} in the env JSON`,
  ].filter(Boolean);
  return needs.length
    ? `Before you connect, fill in ${needs.join(" and ")}.`
    : null;
}

export function McpView() {
  const [tab, setTab] = useState<"installed" | "browse">("installed");
  // Skills front door: the Claude Skills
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
  // Names of the servers with a start, stop or add in progress.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const markBusy = useCallback((name: string, on: boolean) => {
    setBusy((had) => {
      const next = new Set(had);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }, []);
  // Saves run one at a time, each from the list as it is by then: an add can
  // take minutes, and a server removed meanwhile must stay removed.
  const configsRef = useRef(configs);
  configsRef.current = configs;
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const changeConfigs = useCallback(
    (change: (list: McpServerConfig[]) => Promise<McpServerConfig[]>) => {
      const run = saveQueue.current.then(async () => {
        const next = await change(configsRef.current);
        configsRef.current = next;
        setConfigs(next);
      });
      saveQueue.current = run.catch(() => undefined);
      return run;
    },
    [],
  );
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
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<McpRegistryEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  // Soft info banner, distinct from the red error.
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

  // Only the newest question may answer: a slow reply to an earlier search must
  // not replace the results of the current one.
  const browseTurn = useRef(0);
  const loadBrowse = useCallback((q: string, cursor: string | null) => {
    const turn = ++browseTurn.current;
    setBrowseLoading(true);
    api
      .mcpRegistrySearch(q, cursor)
      .then((page) => {
        if (turn !== browseTurn.current) return;
        setEntries((had) =>
          cursor ? [...had, ...page.servers] : page.servers,
        );
        setNext(page.next);
        setErr(null);
      })
      .catch((e) => {
        if (turn !== browseTurn.current) return;
        if (!cursor) setEntries([]);
        setErr(errorText(e));
      })
      .finally(() => {
        if (turn === browseTurn.current) setBrowseLoading(false);
      });
  }, []);

  useEffect(() => {
    if (tab !== "browse") return;
    setBrowseLoading(true);
    const t = setTimeout(() => loadBrowse(query.trim(), null), 250);
    return () => clearTimeout(t);
  }, [tab, query, loadBrowse]);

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
      markBusy(cfg.name, true);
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
        markBusy(cfg.name, false);
      }
    },
    [markBusy, refresh],
  );

  const stopServer = useCallback(
    async (name: string) => {
      markBusy(name, true);
      try {
        await api.mcpStopServer(name);
        await refresh();
      } catch (e) {
        setErr(String(e));
      } finally {
        markBusy(name, false);
      }
    },
    [markBusy, refresh],
  );

  // Saves first, then stops the server and deletes its stored credentials.
  const removeConfig = useCallback(
    async (cfg: McpServerConfig) => {
      setErr(null);
      try {
        await changeConfigs((list) =>
          removeMcpConfig(list, cfg.name, updateSettings),
        );
      } catch (e) {
        setErr(`Couldn't remove '${cfg.name}': ${errorText(e)}`);
      }
      await refresh();
    },
    [changeConfigs, refresh, updateSettings],
  );

  // Add a server from the manual/prefilled form.
  const submitForm = useCallback(async () => {
    if (!form) return;
    const name = deriveName(form.name.trim() || "server");
    if (configs.some((c) => c.name === name)) {
      setErr(`A server named '${name}' already exists.`);
      return;
    }
    markBusy(name, true);
    setErr(null);
    try {
      let cfg: McpServerConfig;
      if (form.kind === "remote") {
        if (!form.url.trim()) {
          setErr("Remote URL required.");
          return;
        }
        await api.mcpStartRemoteServer(
          name,
          form.url.trim(),
          form.token || undefined,
        );
        cfg = { name, command: "", url: form.url.trim(), enabled: true };
      } else {
        const args = splitArgs(form.args);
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
              return;
            }
            env = parsed as Record<string, string>;
          } catch {
            setErr("Env must be a JSON object.");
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
        await changeConfigs((list) =>
          saveStartedConfig(list, cfg, updateSettings),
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
      markBusy(name, false);
    }
  }, [form, configs, changeConfigs, markBusy, refresh, updateSettings]);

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
    markBusy(name, true);
    setErr(null);
    try {
      await api.mcpOauthConnect(name, form.url.trim());
      try {
        await changeConfigs((list) =>
          saveStartedConfig(
            list,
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
      markBusy(name, false);
    }
  }, [form, configs, changeConfigs, markBusy, refresh, updateSettings]);

  // One-click add from a registry card.
  const addFromEntry = useCallback((e: McpRegistryEntry) => {
    const base = deriveName(e.id);
    let name = base;
    for (let n = 2; configsRef.current.some((c) => c.name === name); n++)
      name = normalizeServerName(`${base.slice(0, 60)}-${n}`);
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
        "This server has no npm or PyPI package. Fill in the command yourself.",
      );
      return;
    }
    setForm({
      open: true,
      kind: "stdio",
      name,
      command: launch.command,
      args: launch.args.map(quoteArg).join(" "),
      env: e.env_required.length
        ? JSON.stringify(Object.fromEntries(e.env_required.map((v) => [v, ""])))
        : "",
      envFiles: "",
      url: "",
      token: "",
    });
    setTab("installed");
    setNote(stillNeeded(e));
  }, []);

  const tabBarInner = (
    <>
      <button
        role="tab"
        aria-selected={tab === "installed"}
        className={`mcp-tab${tab === "installed" ? " sel" : ""}`}
        onClick={() => {
          setErr(null);
          setNote(null);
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
          setNote(null);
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
      <div className="mcp-tabs" role="tablist">
        {tabBarInner}
      </div>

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
                placeholder="args (space-separated; quote one with spaces, e.g. -y @modelcontextprotocol/server-filesystem ~/dir)"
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
              disabled={busy.size > 0}
            >
              {busy.size > 0 ? "Connecting…" : "Connect"}
            </Button>
            {form.kind === "remote" && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void submitOauth()}
                disabled={busy.size > 0}
                title="Authorize in your browser — no API key needed (if the server supports OAuth)"
              >
                {busy.size > 0 ? (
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
                      disabled={busy.has(cfg.name)}
                    >
                      Stop
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void startConfig(cfg)}
                      disabled={busy.has(cfg.name)}
                      aria-busy={busy.has(cfg.name)}
                    >
                      {busy.has(cfg.name) ? (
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
                    disabled={busy.has(cfg.name)}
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
              {entries.map((e) => {
                const installed = configs.some((c) => isEntryConfig(c, e));
                const launch =
                  e.transport === "package" ? packageLaunch(e) : null;
                const canAdd = e.transport === "remote" || launch !== null;
                return (
                  <div className="mcp-card" key={e.id}>
                    <div className="mcp-card-head">
                      <span className="mcp-card-name" title={e.id}>
                        {e.title}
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
              {next && entries.length > 0 && (
                <div className="mcp-more">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={browseLoading}
                    onClick={() => loadBrowse(query.trim(), next)}
                  >
                    {browseLoading ? "Loading…" : "Show more"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
