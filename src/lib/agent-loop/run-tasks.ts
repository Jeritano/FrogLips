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
 * Whether what a run leaves behind (see {@link RunTasks}) stops when the run
 * ends: in every Flow run, whoever started it, in runs nobody can answer, in
 * remote runs, and in the helpers of all of them. A chat's keeps running.
 */
export function tasksEndWithRun(opts: {
  noPersonToAsk?: boolean;
  origin?: RunOrigin;
}): boolean {
  const root = rootOf(opts.origin)?.kind;
  return opts.noPersonToAsk === true || root === "remote" || root === "flow";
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

/** True for the result of a call that was turned away before it ran. */
function refused(result: string): boolean {
  try {
    return (JSON.parse(result) as { ok?: unknown } | null)?.ok === false;
  } catch {
    return false;
  }
}

/** The run that opened the page in the browser tool. The whole app has one. */
let pageOpenedBy: RunTasks | null = null;

/**
 * What one run started that stops when it ends: background tasks no person
 * approved in the dialog, and the page it opened in the browser tool. The
 * cards of a Flow run and their helpers share one, so a server the first card
 * starts is there for the next.
 */
export class RunTasks {
  private readonly ids = new Set<string>();
  private ended = false;

  constructor(private readonly active: boolean) {}

  /**
   * Note what a tool call starts, from the call itself: a call whose run was
   * stopped meanwhile may still start its task, which is then stopped at once.
   * A task a person approved in the dialog keeps running until it ends or is
   * cancelled.
   */
  watch(fnName: string, personApproved: boolean, call: Promise<string>): void {
    const page = fnName === "browser_navigate";
    const task = this.active && !personApproved && fnName === "task_create";
    if (!page && !task) return;
    call.then(
      (result) => {
        const id = task ? startedTaskId(result) : null;
        if (id) this.ids.add(id);
        if (page && !refused(result)) pageOpenedBy = this;
        if (this.ended) void this.stopAll();
      },
      () => {},
    );
  }

  /** Stop every task noted and close the page. A task that already ended is
   *  left as it is, and so is a page another run opened since. */
  async stopAll(): Promise<void> {
    this.ended = true;
    const ids = [...this.ids];
    this.ids.clear();
    for (const id of ids) {
      await quietly("a background task of the run had already ended", api.taskCancel(id));
    }
    if (this.active && pageOpenedBy === this) {
      pageOpenedBy = null;
      await quietly("the page the run opened could not be closed", api.agentBrowserClose());
    }
  }
}

async function quietly(message: string, call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (e) {
    logDiag({ level: "info", source: "agent-loop", message, detail: e });
  }
}
