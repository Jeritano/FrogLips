import { useCallback, useState } from "react";
import { api } from "../../lib/tauri-api";
import { logDiag } from "../../lib/diagnostics";
import { usePollWhileVisible } from "../../hooks/usePollWhileVisible";
import type { McpServerInfo } from "../../types";

/**
 * What the backend says about the servers it started, and the names of their
 * tools, read again every 4 s while the window is visible. `setErr` must keep
 * one identity.
 */
export function useRunningServers(setErr: (message: string) => void) {
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [tools, setTools] = useState<Record<string, string[]>>({});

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
  }, [setErr]);
  usePollWhileVisible(refresh, 4000);

  return { servers, tools, refresh };
}
