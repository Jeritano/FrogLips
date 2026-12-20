import { logDiag } from "../diagnostics";
import { api } from "../tauri-api";

const shown = new Set<string>();

/**
 * Tell the user that a scheduled flow did not run, and why. Always logged; the
 * desktop notification appears once per flow and reason until the app restarts,
 * so a flow that is due every few minutes does not flood the screen.
 */
export function reportScheduledRefusal(
  workflowId: number,
  flowName: string,
  reason: string,
): void {
  logDiag({
    level: "warn",
    source: "workflow-schedule",
    message: `scheduled run of "${flowName}" did not start: ${reason}`,
  });
  const key = `${workflowId}:${reason}`;
  if (shown.has(key)) return;
  shown.add(key);
  notifyFlow("Scheduled flow did not run", `${flowName}: ${reason}`);
}

/** Best-effort desktop notification. */
export function notifyFlow(title: string, body: string): void {
  api.agentShowNotification(title, body).catch((e) =>
    logDiag({
      level: "warn",
      source: "workflow-schedule",
      message: `could not show the notification "${title}"`,
      detail: e,
    }),
  );
}
