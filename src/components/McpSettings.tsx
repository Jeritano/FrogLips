import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/tauri-api";
import { logDiag } from "../lib/diagnostics";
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
  splitArgs,
  parseFileVariables,
  variablesInEnvironment,
  environmentNote,
} from "../lib/mcp-servers";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../contexts/SettingsContext";
import { ErrorBar } from "./ErrorBar";
import { VisibleText } from "./VisibleText";
import type { McpServerConfig, McpServerInfo } from "../types";

/* ── MCP servers settings pane ────────────────────────────────────────── */
/*
 * Lets the user add/remove MCP servers, start/stop/restart them, and inspect
 * the tools each server exposes.
 *
 * Security: the `command` and `args` fields run with the app's full user
 * privileges. We surface a prominent warning so the user understands the
 * trust boundary. No autodiscovery from the network — only user-entered
 * configs are spawned.
 */

interface Props {
  /** Called whenever the user adds/removes/toggles a server so the parent can
   *  refresh persisted settings. */
  onConfigsChanged?: () => void;
}

export function McpSettings({ onConfigsChanged }: Props) {
  // First paint from the pre-paint cache; reconcile against the authoritative
  // settings.json on mount (see lib/mcp-servers). Writes go to settings.json
  // first, mirroring the legacy Tools-hub behavior so both surfaces agree.
  const [configs, setConfigs] = useState<McpServerConfig[]>(() =>
    readCachedConfigs(),
  );
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [tools, setTools] = useState<Record<string, string[]>>({});
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // True while "Add & start" runs (an npx start can download for a while).
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  // The list as it is now, for saves that follow a slow start.
  const configsRef = useRef(configs);
  configsRef.current = configs;
  const [draftName, setDraftName] = useState("");
  const [draftCommand, setDraftCommand] = useState("");
  const [draftArgs, setDraftArgs] = useState("");
  const [draftEnv, setDraftEnv] = useState("");
  const [draftFiles, setDraftFiles] = useState("");
  const [stderrPanel, setStderrPanel] = useState<{
    name: string;
    text: string;
  } | null>(null);
  // Tauri 2 webview disables window.confirm — use an inline two-click pattern
  // so the destructive flow can't short-circuit silently.
  const removeConfirm = useTwoClickConfirm();

  const refresh = useCallback(async () => {
    try {
      const raw = await api.mcpListServers();
      const list = Array.isArray(raw) ? raw : [];
      setServers(list);
      const toolMap: Record<string, string[]> = {};
      for (const s of list) {
        try {
          const ts = await api.mcpListTools(s.name);
          toolMap[s.name] = Array.isArray(ts) ? ts.map((t) => t.name) : [];
        } catch (err) {
          logDiag({
            level: "info",
            source: "mcp",
            message: `mcpListTools '${s.name}' failed (server may be mid-restart)`,
            detail: err,
          });
        }
      }
      setTools(toolMap);
    } catch (e) {
      setErr(String(e));
    }
  }, []);

  useEffect(() => {
    refresh();
    // Light polling — keeps status fresh after start/stop without the
    // complexity of event-based push. Skips ticks while the window is
    // hidden and refreshes immediately on regaining visibility (perf M31 —
    // same gate McpView got).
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

  // Reconcile the configured set against the authoritative settings.json once
  // on mount (cache → settings.json migration is lossless; see lib/mcp-servers).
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

  // Starts local and remote servers alike (a remote restart reuses only a
  // token saved for that server's address).
  async function startConfig(cfg: McpServerConfig): Promise<boolean> {
    setErr(null);
    try {
      await startMcpConfig(cfg);
      refresh();
      return true;
    } catch (e) {
      setErr(`Start '${cfg.name}': ${errorText(e)}`);
      return false;
    }
  }

  async function stopServer(name: string) {
    setErr(null);
    try {
      await api.mcpStopServer(name);
      refresh();
    } catch (e) {
      setErr(`Stop '${name}': ${e}`);
    }
  }

  async function restartConfig(cfg: McpServerConfig) {
    await stopServer(cfg.name).catch((err) =>
      logDiag({
        level: "warn",
        source: "mcp",
        message: `restartConfig: stop '${cfg.name}' threw before restart`,
        detail: err,
      }),
    );
    await startConfig(cfg);
  }

  // Same removal path as the Tools hub: save the list without the server,
  // then stop it and delete every credential stored for it.
  async function removeConfig(name: string) {
    setErr(null);
    try {
      setConfigs(await removeMcpConfig(configs, name, updateSettings));
      onConfigsChanged?.();
    } catch (e) {
      setErr(`Couldn't remove '${name}': ${errorText(e)}`);
    }
    refresh();
  }

  async function addServer() {
    if (startingRef.current) return;
    setErr(null);
    const rawName = draftName.trim();
    const command = draftCommand.trim();
    if (!rawName || !command) {
      setErr("Name and command are required.");
      return;
    }
    const name = normalizeServerName(rawName);
    if (configs.some((c) => c.name === name)) {
      setErr(`A server named '${name}' already exists.`);
      return;
    }
    const args = splitArgs(draftArgs);
    let env: Record<string, string> = {};
    if (draftEnv.trim()) {
      try {
        const parsed = JSON.parse(draftEnv);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setErr('env must be a JSON object, e.g. {"FOO":"bar"}');
          return;
        }
        for (const [k, v] of Object.entries(parsed)) {
          if (!["string", "number", "boolean"].includes(typeof v)) {
            setErr(`env '${k}' must be a text value`);
            return;
          }
          env[k] = String(v);
        }
      } catch (e) {
        setErr(`env must be valid JSON: ${e}`);
        return;
      }
    }
    const envFiles = parseFileVariables(draftFiles);
    const cfg: McpServerConfig = {
      name,
      command,
      args,
      env,
      ...(envFiles.length > 0 ? { env_files: envFiles } : {}),
      enabled: true,
    };
    // Start first and save only a server that actually connected, so a broken
    // command is never relaunched at every app start. The draft stays open on
    // failure so nothing typed is lost.
    startingRef.current = true;
    setStarting(true);
    try {
      if (!(await startConfig(cfg))) return;
      try {
        setConfigs(
          await saveStartedConfig(configsRef.current, cfg, updateSettings),
        );
        onConfigsChanged?.();
      } catch (e) {
        setErr(`Couldn't save '${name}', so it was not added: ${errorText(e)}`);
        refresh();
        return;
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
    setDraftName("");
    setDraftCommand("");
    setDraftArgs("");
    setDraftEnv("");
    setDraftFiles("");
    setAdding(false);
  }

  async function showStderr(name: string) {
    if (stderrPanel?.name === name) {
      setStderrPanel(null);
      return;
    }
    try {
      const text = await api.mcpServerStderr(name);
      setStderrPanel({
        name,
        text: text && text.trim() ? text : "(no stderr captured)",
      });
    } catch (e) {
      setStderrPanel({ name, text: String(e) });
    }
  }

  const runningByName = new Map(servers.map((s) => [s.name, s]));

  return (
    <div style={{ marginTop: 8 }}>
      <div className="agent-settings-row">
        <span className="agent-settings-label">MCP servers:</span>
        <span className="agent-settings-hint">
          External tool providers (stdio JSON-RPC). Spawn with full user
          privileges — only add commands you trust.
        </span>
      </div>
      {configs.length === 0 && (
        <div className="agent-settings-hint" style={{ padding: "4px 0 8px 0" }}>
          No MCP servers configured. Example:{" "}
          <code>npx -y @modelcontextprotocol/server-filesystem /tmp</code>
        </div>
      )}
      {configs.map((cfg) => {
        const live = runningByName.get(cfg.name);
        const status = live?.status ?? "stopped";
        const toolNames = tools[cfg.name] ?? [];
        return (
          <div
            key={cfg.name}
            style={{
              border: "1px solid var(--border)",
              borderRadius: 6,
              padding: 8,
              marginBottom: 8,
              background: "var(--surface)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <strong style={{ fontSize: 13 }}>{cfg.name}</strong>
              <span
                className={`agent-status-pill status-${status === "running" ? "tool" : "idle"}`}
                style={{ fontSize: 11 }}
              >
                {status}
              </span>
              <span className="agent-settings-hint" style={{ fontSize: 11 }}>
                {live ? `${live.tool_count} tools` : "not running"}
              </span>
              <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
                {status === "running" ? (
                  <button
                    className="agent-settings-btn"
                    onClick={() => stopServer(cfg.name)}
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    className="agent-settings-btn"
                    onClick={() => startConfig(cfg)}
                  >
                    Start
                  </button>
                )}
                <button
                  className="agent-settings-btn"
                  onClick={() => restartConfig(cfg)}
                >
                  Restart
                </button>
                <button
                  className="agent-settings-btn"
                  onClick={() => showStderr(cfg.name)}
                >
                  Stderr
                </button>
                <button
                  className="agent-settings-btn"
                  disabled={starting}
                  onClick={() =>
                    removeConfirm.request(cfg.name, (n) => {
                      void removeConfig(n);
                    })
                  }
                >
                  {removeConfirm.labelFor(cfg.name, "Remove")}
                </button>
              </div>
            </div>
            <div
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
                padding: "4px 0",
              }}
            >
              <code>
                {isRemoteConfig(cfg)
                  ? (cfg.url ?? "remote")
                  : `${cfg.command}${cfg.args && cfg.args.length ? " " + cfg.args.join(" ") : ""}`}
              </code>
            </div>
            {variablesInEnvironment(cfg).length > 0 && (
              <div
                className="agent-settings-hint"
                style={{ fontSize: 11 }}
                role="note"
              >
                ⚠ {environmentNote(variablesInEnvironment(cfg))}
              </div>
            )}
            {live?.last_error && (
              <ErrorBar
                message={`Server error: ${live.last_error}`}
                dismissable={false}
                onRetry={() => restartConfig(cfg)}
                retryLabel="Restart"
              />
            )}
            {toolNames.length > 0 && (
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                tools:{" "}
                {toolNames.map((n) => `mcp__${cfg.name}__${n}`).join(", ")}
              </div>
            )}
            {stderrPanel?.name === cfg.name && (
              <pre
                style={{
                  marginTop: 6,
                  padding: 6,
                  fontSize: 11,
                  maxHeight: 180,
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 4,
                  color: "var(--text-muted)",
                }}
              >
                <VisibleText text={stderrPanel.text} />
              </pre>
            )}
          </div>
        );
      })}

      {!adding ? (
        <button className="agent-settings-btn" onClick={() => setAdding(true)}>
          + Add MCP server
        </button>
      ) : (
        <div
          style={{
            border: "1px solid var(--border)",
            borderRadius: 6,
            padding: 8,
            background: "var(--surface)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <input
            placeholder="name (letters, digits, - or a single _)"
            aria-label="MCP server name"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            style={inputStyle}
          />
          <input
            placeholder="command (e.g. npx)"
            aria-label="MCP server command"
            value={draftCommand}
            onChange={(e) => setDraftCommand(e.target.value)}
            style={inputStyle}
          />
          <input
            placeholder="args (space-separated, e.g. -y @modelcontextprotocol/server-filesystem /tmp)"
            aria-label="MCP server arguments"
            value={draftArgs}
            onChange={(e) => setDraftArgs(e.target.value)}
            style={inputStyle}
          />
          <input
            placeholder='env as JSON, e.g. {"FOO":"bar"}'
            aria-label="MCP server environment variables as JSON"
            value={draftEnv}
            onChange={(e) => setDraftEnv(e.target.value)}
            style={inputStyle}
          />
          <input
            placeholder="give as files (variable names, e.g. API_KEY: the server gets API_KEY_FILE)"
            aria-label="MCP server variables given as files"
            value={draftFiles}
            onChange={(e) => setDraftFiles(e.target.value)}
            style={inputStyle}
          />
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            ⚠ This command runs with full user privileges. Only add servers you
            trust. While it runs, other programs you run, commands the agent
            runs included, can read its environment variables: give it only
            the tokens it needs. For a server that reads a NAME_FILE variable,
            list NAME under "give as files": its value is then written to a
            private file agent commands cannot read, and only the path is in
            the environment.
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              className="agent-settings-btn"
              disabled={starting}
              onClick={() => void addServer()}
            >
              Add & start
            </button>
            <button
              className="agent-settings-btn"
              onClick={() => {
                setAdding(false);
                setErr(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <ErrorBar message={err} onDismiss={() => setErr(null)} />
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: "var(--bg)",
  color: "var(--text)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  padding: "4px 6px",
  fontSize: 12,
  fontFamily: "inherit",
};
