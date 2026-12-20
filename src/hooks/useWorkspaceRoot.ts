import { useCallback, useEffect, useState } from "react";
import { logDiag } from "../lib/diagnostics";
import { WORKSPACE_CHANGED_EVENT } from "../lib/run-lease";
import { api, type WorkspaceStatus } from "../lib/tauri-api";
import { useTauriEvent } from "./useTauriEvent";

/**
 * The agent workspace, kept in step with every window: a change made anywhere
 * shows up here at once. null = no folder chosen; undefined = not known yet.
 * For display only. A run reads the folder from its lease.
 */
export function useWorkspaceRoot(): string | null | undefined {
  const [root, setRoot] = useState<string | null | undefined>(undefined);

  useTauriEvent<WorkspaceStatus>(
    WORKSPACE_CHANGED_EVENT,
    useCallback((e) => setRoot(e.payload.workspace_root), []),
  );

  useEffect(() => {
    let alive = true;
    api
      .agentGetWorkspace()
      .then((p) => {
        // A change event that arrived first is newer than this answer.
        if (alive) setRoot((cur) => (cur === undefined ? (p ?? null) : cur));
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

  return root;
}
