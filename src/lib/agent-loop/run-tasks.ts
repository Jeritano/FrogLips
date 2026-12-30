import { api } from "../tauri-api";
import { logDiag } from "../diagnostics";
import type { RunOrigin } from "./types";

/** The run a subagent belongs to, followed up to the run that started it. */
function rootOf(origin: RunOrigin | undefined): RunOrigin | undefined {
  let o = origin;
  while (o?.kind === "subagent" && o.parent) o = o.parent;
  return o;
}

/**
 * Whether the background tasks a run starts without a person's approval in
 * the dialog stop when the run ends: in runs nobody can answer (scheduled and
 * unattended Flows, and their helpers) and in remote runs.
 */
export function tasksEndWithRun(opts: {
  noPersonToAsk?: boolean;
  origin?: RunOrigin;
}): boolean {
  return opts.noPersonToAsk === true || rootOf(opts.origin)?.kind === "remote";
}

/** The id of the task a `task_create` result says was started. */
export function startedTaskId(result: string): string | null {
  try {
    const r = JSON.parse(result) as { id?: unknown } | null;
    return r && typeof r.id === "string" && r.id.length > 0 ? r.id : null;
  } catch {
    return null;
  }
}

/** The background tasks one run started that stop when it ends. */
export class RunTasks {
  private readonly ids = new Set<string>();

  constructor(private readonly active: boolean) {}

  /** Note what a tool call started. A task a person approved in the dialog
   *  keeps running until it ends or is cancelled. */
  note(fnName: string, personApproved: boolean, result: string): void {
    if (!this.active || personApproved || fnName !== "task_create") return;
    const id = startedTaskId(result);
    if (id) this.ids.add(id);
  }

  /** Stop every task noted. One that already ended is left as it is. */
  async stopAll(): Promise<void> {
    const ids = [...this.ids];
    this.ids.clear();
    for (const id of ids) {
      try {
        await api.taskCancel(id);
      } catch (e) {
        logDiag({
          level: "info",
          source: "agent-loop",
          message: "a background task of the run had already ended",
          detail: e,
        });
      }
    }
  }
}
