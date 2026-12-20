import { useCallback, useEffect, useState } from "react";
import { logDiag } from "../lib/diagnostics";
import { WORKSPACE_CHANGED_EVENT } from "../lib/run-lease";
import { api, type WorkspaceStatus } from "../lib/tauri-api";
import { useTauriEvent } from "./useTauriEvent";

/**
 * The agent workspace, kept in step with every window: a change made anywhere,
 * or a folder that comes back on its own, shows up here at once. undefined =
 * not known yet. For display only. A run reads the folder from its lease.
 */
export function useWorkspaceStatus(): WorkspaceStatus | undefined {
  const [status, setStatus] = useState<WorkspaceStatus | undefined>(undefined);

  useTauriEvent<WorkspaceStatus>(
    WORKSPACE_CHANGED_EVENT,
    useCallback((e) => setStatus(e.payload), []),
  );

  useEffect(() => {
    let alive = true;
    Promise.resolve()
      .then(() => api.agentWorkspaceStatus())
      .then((st) => {
        // A change event that arrived first is newer than this answer.
        if (alive) setStatus((cur) => cur ?? st);
      })
      .catch((err) =>
        logDiag({
          level: "warn",
          source: "workspace",
          message: "could not read the agent workspace",
          detail: err,
        }),
      );
    return () => {
      alive = false;
    };
  }, []);

  return status;
}

/**
 * The folder in force. null = no folder chosen, or the chosen one is not
 * available; use {@link useWorkspaceStatus} where the two must be told apart.
 */
export function useWorkspaceRoot(): string | null | undefined {
  return useWorkspaceStatus()?.workspace_root;
}
