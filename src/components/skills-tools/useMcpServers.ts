import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../../contexts/SettingsContext";
import { announce } from "../../lib/announce";
import {
  errorText,
  persistConfigs,
  readCachedConfigs,
  reconcileConfigs,
  setMcpEnabled,
  startMcpConfig,
} from "../../lib/mcp-servers";
import { api } from "../../lib/tauri-api";
import type { McpServerConfig, McpServerInfo } from "../../types";

/** An MCP server is ON unless its config has enabled === false (undefined = on,
 *  matching the chat-loop gating default). */
export function mcpEnabled(cfg: McpServerConfig): boolean {
  return cfg.enabled !== false;
}

/**
 * The MCP servers from the settings and how each one is doing, asked every few
 * seconds while the page is seen. `busy` is the name of the server that is
 * being started or stopped, or whose tool list is being accepted.
 */
export function useMcpServers(
  browseOpen: boolean,
  onError: (e: string | null) => void,
) {
  const updateSettings = useUpdateSettings();
  const getSettings = useSettingsGetter();
  const [configs, setConfigs] = useState<McpServerConfig[]>(() =>
    readCachedConfigs(),
  );
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getSettings()
      .then((s) => {
        if (cancelled) return;
        const { configs: reconciled, migrated } = reconcileConfigs(s);
        setConfigs(reconciled);
        if (migrated)
          persistConfigs(reconciled, updateSettings).catch((e) =>
            onError(`Couldn't save MCP servers: ${errorText(e)}`),
          );
      })
      .catch(() => {
        /* keep cached list */
      });
    return () => {
      cancelled = true;
    };
  }, [getSettings, updateSettings]);

  const refreshing = useRef(false);
  const refreshServers = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const raw = await api.mcpListServers();
      setServers(Array.isArray(raw) ? raw : []);
    } catch {
      /* transient — keep prior status */
    } finally {
      refreshing.current = false;
    }
  }, []);

  useEffect(() => {
    void refreshServers();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refreshServers();
    }, 4000);
    const onVis = () => {
      if (document.visibilityState === "visible") void refreshServers();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refreshServers]);

  // Re-read configs when the browse overlay closes (the user may have added a
  // server there) and after any local change.
  useEffect(() => {
    if (browseOpen) return;
    void getSettings()
      .then((s) => setConfigs(reconcileConfigs(s).configs))
      .catch(() => undefined);
    void refreshServers();
  }, [browseOpen, getSettings, refreshServers]);

  const statusByName = useMemo(() => {
    const m: Record<string, McpServerInfo> = {};
    for (const s of servers) m[s.name] = s;
    return m;
  }, [servers]);

  // Toggles run one at a time, each on the freshest list, so rapid toggles
  // build on each other's saved result instead of a stale snapshot.
  const configsRef = useRef(configs);
  useEffect(() => {
    configsRef.current = configs;
  }, [configs]);
  const toggleQueue = useRef<Promise<void>>(Promise.resolve());

  const toggleMcpEnabled = useCallback(
    (cfg: McpServerConfig) => {
      toggleQueue.current = toggleQueue.current.then(async () => {
        const current =
          configsRef.current.find((c) => c.name === cfg.name) ?? cfg;
        const enable = !mcpEnabled(current);
        try {
          // Saves settings.json first; turning a server off also stops it.
          const next = await setMcpEnabled(
            configsRef.current,
            cfg.name,
            enable,
            updateSettings,
          );
          configsRef.current = next;
          setConfigs(next);
          if (!enable) void refreshServers();
          announce(
            enable
              ? `Enabled MCP server ${cfg.name}`
              : `Disabled MCP server ${cfg.name}`,
          );
        } catch (e) {
          onError(
            `Couldn't ${enable ? "enable" : "disable"} MCP server ${cfg.name}: ${errorText(e)}`,
          );
        }
      });
    },
    [updateSettings, refreshServers, onError],
  );

  const startServer = useCallback(
    async (cfg: McpServerConfig) => {
      setBusy(cfg.name);
      onError(null);
      try {
        await startMcpConfig(cfg);
        await refreshServers();
      } catch (e) {
        onError(
          `Start '${cfg.name}': ${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        setBusy(null);
      }
    },
    [refreshServers, onError],
  );

  const stopServer = useCallback(
    async (name: string) => {
      setBusy(name);
      try {
        await api.mcpStopServer(name);
        await refreshServers();
      } catch (e) {
        onError(String(e));
      } finally {
        setBusy(null);
      }
    },
    [refreshServers, onError],
  );

  return {
    configs,
    statusByName,
    busy,
    setBusy,
    refreshServers,
    toggle: toggleMcpEnabled,
    start: startServer,
    stop: stopServer,
  };
}
