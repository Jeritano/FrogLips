import { logDiag } from "./diagnostics";
import { api, type RunLease, type WorkspaceStatus } from "./tauri-api";

/** Event the native side broadcasts to every window when the root changes. */
export const WORKSPACE_CHANGED_EVENT = "workspace-changed";

/** This page load. A remount keeps it; a reload gets a new one. */
const PAGE_ID = crypto.randomUUID();

/**
 * Release the runs an earlier load of this window left behind (reload or
 * crash). Runs this page started are kept, so a remount never frees the folder
 * under a run that is still going.
 */
export function releaseEarlierPageRuns(): void {
  void api.agentRunReset(PAGE_ID).catch(() => {
    /* best-effort */
  });
}

/**
 * Hold the workspace for the length of `fn`. Every agent run goes through here,
 * so the folder cannot change under a chat, flow, remote or background run. The
 * lease names the folder that is in force; use it instead of cached UI state.
 */
export async function withRunLease<T>(
  fn: (lease: RunLease) => Promise<T>,
): Promise<T> {
  const lease = await api.agentRunBegin(PAGE_ID);
  try {
    return await fn(lease);
  } finally {
    void api.agentRunEnd(lease.token).catch((err) =>
      logDiag({
        level: "warn",
        source: "agent-loop",
        message: "agentRunEnd failed; the workspace stays locked until reload",
        detail: err,
      }),
    );
  }
}

/** Why unattended work must not start now, or null when the folder is usable. */
export function workspaceUnavailableReason(
  status: WorkspaceStatus,
): string | null {
  return status.unavailable
    ? `The workspace folder ${status.unavailable} is not available. Reconnect it or choose another folder in Agent settings.`
    : null;
}
