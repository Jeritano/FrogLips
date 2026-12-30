import { useRef, useState } from "react";
import { api } from "../lib/tauri-api";
import { logDiag } from "../lib/diagnostics";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import {
  errorText,
  removeMcpConfig,
  saveStartedConfig,
  startMcpConfig,
} from "../lib/mcp-servers";
import { useMcpConfigs } from "../hooks/useMcpConfigs";
import type { McpServerConfig } from "../types";
import { ErrorBar } from "./ErrorBar";
import { AddServer } from "./mcp-settings/AddServer";
import { ServerCard } from "./mcp-settings/ServerCard";
import { useRunningServers } from "./mcp-settings/useRunningServers";

interface Props {
  /** Called whenever the user adds/removes/toggles a server so the parent can
   *  refresh persisted settings. */
  onConfigsChanged?: () => void;
}

/**
 * The MCP servers pane in Settings: add/remove servers, start/stop/restart
 * them, and see the tools each one offers.
 *
 * Security: the `command` and `args` fields run with the app's full user
 * privileges, and the pane says so. Nothing is looked up on the network: only
 * servers the user typed in are started.
 */
export function McpSettings({ onConfigsChanged }: Props) {
  const [err, setErr] = useState<string | null>(null);
  const { servers, tools, refresh } = useRunningServers(setErr);
  const { configs, setConfigs, configsRef, updateSettings } =
    useMcpConfigs(setErr);
  // True while "Add & start" runs (an npx start can download for a while).
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [stderrPanel, setStderrPanel] = useState<{
    name: string;
    text: string;
  } | null>(null);
  const removeConfirm = useTwoClickConfirm();

  // Starts local and remote servers alike (a remote restart reuses only a
  // token saved for that server's address).
  async function startConfig(cfg: McpServerConfig): Promise<boolean> {
    setErr(null);
    try {
      await startMcpConfig(cfg);
      void refresh();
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
      void refresh();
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
    void refresh();
  }

  // Start first and save only a server that actually connected, so a broken
  // command is never relaunched at every app start.
  async function addConfig(cfg: McpServerConfig): Promise<boolean> {
    if (startingRef.current) return false;
    startingRef.current = true;
    setStarting(true);
    try {
      if (!(await startConfig(cfg))) return false;
      try {
        setConfigs(
          await saveStartedConfig(configsRef.current, cfg, updateSettings),
        );
        onConfigsChanged?.();
        return true;
      } catch (e) {
        setErr(
          `Couldn't save '${cfg.name}', so it was not added: ${errorText(e)}`,
        );
        void refresh();
        return false;
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }

  async function toggleStderr(name: string) {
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
      {configs.map((cfg) => (
        <ServerCard
          key={cfg.name}
          cfg={cfg}
          live={runningByName.get(cfg.name)}
          toolNames={tools[cfg.name] ?? []}
          stderr={stderrPanel?.name === cfg.name ? stderrPanel.text : null}
          removeLabel={removeConfirm.labelFor(cfg.name, "Remove")}
          removeDisabled={starting}
          onStart={() => void startConfig(cfg)}
          onStop={() => void stopServer(cfg.name)}
          onRestart={() => void restartConfig(cfg)}
          onToggleStderr={() => void toggleStderr(cfg.name)}
          onRemove={() =>
            removeConfirm.request(cfg.name, (n) => void removeConfig(n))
          }
        />
      ))}

      <AddServer
        configs={configs}
        starting={starting}
        onAdd={addConfig}
        setErr={setErr}
      />

      <ErrorBar message={err} onDismiss={() => setErr(null)} />
    </div>
  );
}
