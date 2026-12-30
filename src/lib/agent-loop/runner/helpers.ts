import type { AgentRunOptions } from "../types";
import type { AgentRun } from "./run";

/**
 * The helpers (subagents) a run started. They stop when it stops or returns,
 * so none keeps working with its approvals after it, and only the run itself
 * can wait for them.
 */
export class HelperScope {
  private readonly ended = new AbortController();

  constructor(private readonly run: AbortSignal) {
    if (run.aborted) this.ended.abort();
    else run.addEventListener("abort", this.end, { once: true });
  }

  get signal(): AbortSignal {
    return this.ended.signal;
  }

  readonly end = (): void => {
    this.run.removeEventListener("abort", this.end);
    this.ended.abort();
  };
}

/** What a helper starts from: this run's limits as they stand now, including
 *  those of a skill loaded meanwhile, and the same record of what was read and
 *  which sites are cleared. So neither gets wider by handing work on. */
export function helperOptions(run: AgentRun): AgentRunOptions {
  const { access } = run;
  const { allow } = access.permissions;
  return {
    ...run.opts,
    signal: run.helpers.signal,
    toolAllowlist: allow ? [...allow] : undefined,
    disabledTools: access.switches.disabledTools,
    mcpServerConfigs: access.switches.mcpServerConfigs,
    computerUseEnabled: access.switches.computerUseEnabled,
    projectPolicy: run.projectPolicy,
    egressState: access.egressState,
    runTasks: run.tasks,
  };
}
