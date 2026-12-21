/* ── blackboard node ────────────────────────────────────────────────────────
 *
 * Operate on the card run's own scratchpad (snapshot / summarize / clear).
 * Not advanced-authorable.
 */

import type { WorkflowNodeConfig } from "../../../types";
import {
  clearAll as scratchpadClear,
  snapshotFor as scratchpadSnapshot,
} from "../scratchpad";
import { NODE_META } from "./metadata";
import { fencedSubRun, runSub, taskText } from "./shared";
import type { NodeHandler, NodeRunContext } from "./types";

/** Compile-time structural view of the config fields this handler reads. */
export type BlackboardConfig = Pick<WorkflowNodeConfig, "blackboardOp">;

/** Shown when the card's run holds no scratchpad (a card test, or a run that
 *  found another run's pad in use). */
const NO_PAD_NOTE = "This run has no shared blackboard.";

/** Blackboard: operate on the shared run scratchpad (snapshot / summarize /
 *  clear). Only the pad of the card's own run is read or cleared; a run
 *  without one sees an empty blackboard. */
export async function runBlackboard(ctx: NodeRunContext): Promise<string> {
  const cfg: BlackboardConfig = ctx.card.nodeConfig ?? {};
  const op = cfg.blackboardOp ?? "snapshot";
  const pad = ctx.base.workflowPad ?? null;
  const snap = scratchpadSnapshot(pad);
  const entries = snap?.entries ?? {};
  const json = JSON.stringify(entries, null, 2);
  if (op === "clear") {
    if (!scratchpadClear(pad)) {
      const note = `Blackboard not cleared. ${NO_PAD_NOTE}`;
      ctx.emit(`${note}\n`);
      return note;
    }
    ctx.emit(`Blackboard cleared.\n`);
    return "Blackboard cleared.";
  }
  if (op === "snapshot") {
    const body = Object.keys(entries).length
      ? "```json\n" + json + "\n```"
      : snap
        ? "Blackboard is empty."
        : `Blackboard is empty. ${NO_PAD_NOTE}`;
    ctx.emit(`Blackboard snapshot:\n${body}\n`);
    return body;
  }
  // summarize
  const task = taskText(ctx.base);
  ctx.emit(`Summarizing shared blackboard…\n`);
  return runSub(ctx, {
    userContent: `Summarize the shared workflow state below into a concise briefing for the next agent.${task ? `\n\n## Focus\n${task}` : ""}\n\n## Shared state (JSON)\n${fencedSubRun(json, "workflow-scratchpad")}`,
    stream: true,
  });
}

export const blackboardHandler: NodeHandler = {
  ...NODE_META.blackboard,
  run: runBlackboard,
};
