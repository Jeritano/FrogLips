import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "../../lib/tauri-api";
import {
  errorText,
  removeMcpConfig,
  saveStartedConfig,
  startMcpConfig,
} from "../../lib/mcp-servers";
import { useMcpConfigs } from "../../hooks/useMcpConfigs";
import { usePollWhileVisible } from "../../hooks/usePollWhileVisible";
import type { McpServerConfig, McpServerInfo } from "../../types";

export type McpServers = ReturnType<typeof useMcpServers>;

/**
 * The configured servers, what each is doing, and starting, stopping, adding
 * and removing them. Problems go to `setErr`, which must keep one identity.
 */
export function useMcpServers(setErr: (message: string | null) => void) {
  const { configs, setConfigs, configsRef, updateSettings } =
    useMcpConfigs(setErr);
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [tools, setTools] = useState<Record<string, string[]>>({});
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
    [configsRef, setConfigs],
  );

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
  }, [setErr]);
  usePollWhileVisible(refresh, 4000);

  const start = useCallback(
    async (cfg: McpServerConfig) => {
      markBusy(cfg.name, true);
      setErr(null);
      try {
        // Remote restart: Rust attaches a token only if it was saved for
        // this server's address.
        await startMcpConfig(cfg);
        await refresh();
      } catch (e) {
        setErr(`Start '${cfg.name}': ${errorText(e)}`);
      } finally {
        markBusy(cfg.name, false);
      }
    },
    [markBusy, refresh, setErr],
  );

  const stop = useCallback(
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
    [markBusy, refresh, setErr],
  );

  // Saves first, then stops the server and deletes its stored credentials.
  const remove = useCallback(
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
    [changeConfigs, refresh, updateSettings, setErr],
  );

  /** Start a new server with `connect` and save it only once it runs.
   *  `onAdded` is called when it is saved. */
  const add = useCallback(
    async (
      cfg: McpServerConfig,
      connect: () => Promise<unknown>,
      onAdded: () => void,
    ) => {
      markBusy(cfg.name, true);
      setErr(null);
      try {
        await connect();
        try {
          await changeConfigs((list) =>
            saveStartedConfig(list, cfg, updateSettings),
          );
        } catch (e) {
          setErr(
            `Couldn't save '${cfg.name}', so it was not added: ${errorText(e)}`,
          );
          await refresh();
          return;
        }
        onAdded();
        await refresh();
      } catch (e) {
        setErr(errorText(e));
      } finally {
        markBusy(cfg.name, false);
      }
    },
    [changeConfigs, markBusy, refresh, updateSettings, setErr],
  );

  return { configs, statusByName, tools, busy, start, stop, remove, add };
}
