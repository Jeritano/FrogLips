import { noteUserText } from "../egress";
import type { AgentRun } from "./run";

/**
 * Add what the user sent to the running agent as new messages; true when there
 * was any. Called between turns, where every tool call has its result, so the
 * model sees it with its next request. `reply` = the reply that would end the
 * run now.
 */
export function takeSteering(run: AgentRun, reply?: string): boolean {
  let added = false;
  for (const item of run.opts.drainSteeringMessages?.(reply) ?? []) {
    const { text, provenance } =
      typeof item === "string" ? { text: item, provenance: undefined } : item;
    if (!text.trim()) continue;
    run.transcript.add("user", text, provenance ? { provenance } : {});
    noteUserText(run.access.egressState, text, false, provenance);
    added = true;
  }
  return added;
}
