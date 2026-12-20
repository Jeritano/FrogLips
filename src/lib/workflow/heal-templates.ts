/* ── Saved-flow upkeep ───────────────────────────────────────────────────────
 *
 * Templates are copied into the user's flows, so a corrected template does not
 * reach copies made earlier. This pass brings the few things that were wrong in
 * old copies up to date when the Flows page loads, and nothing else:
 *
 *   1. A card that used to ask for a real password is replaced by its current
 *      version (any flow; see legacy-cards.ts).
 *   2. An authorization card gets the yes/no question that now guards the rest
 *      of the flow (any flow).
 *   3. The old verify command `"npm test"` becomes the template's
 *      auto-detecting one. Only in a copy of a template, recognized by its set
 *      of card ids; prompts may differ, because users edit them.
 *
 * It never grants anything: auto-approve, tools, schedule and review state are
 * the user's decision. A card still waiting for review is not given a new
 * command either. Everything else stays exactly as saved.
 *
 * Pure function, no IO. The caller (WorkflowsPage) saves the changed flows.
 * Idempotent: a second pass reports `changed:false`.
 */

import type { Workflow, WorkflowCard } from "../../types";
import { gateQuestion, replaceRetiredCard } from "./legacy-cards";
import { FLOW_TEMPLATES } from "./templates";

export interface HealResult {
  workflow: Workflow;
  changed: boolean;
}

const STALE_VERIFY_CMD = "npm test";

/** The template `wf` was copied from: same card count, same set of card ids. */
function sourceTemplate(wf: Workflow): Map<string, WorkflowCard> | null {
  for (const t of FLOW_TEMPLATES) {
    const byId = new Map(t.graph.cards.map((c) => [c.id, c]));
    if (
      wf.graph.cards.length === byId.size &&
      wf.graph.cards.every((c) => byId.has(c.id))
    ) {
      return byId;
    }
  }
  return null;
}

/** Returns `saved` itself when there is nothing to bring up to date. */
function healCard(saved: WorkflowCard, tpl?: WorkflowCard): WorkflowCard {
  let next = replaceRetiredCard(saved);

  const question = gateQuestion(next);
  if (question && !next.nodeConfig?.confirmBeforeNext) {
    next = {
      ...next,
      nodeConfig: {
        ...next.nodeConfig,
        confirmBeforeNext: question,
        onExceed: "stop",
      },
    };
  }

  const verifyCmd = tpl?.nodeConfig?.verifyCmd;
  if (
    verifyCmd &&
    !next.needsReview &&
    next.nodeConfig?.verifyCmd === STALE_VERIFY_CMD
  ) {
    next = { ...next, nodeConfig: { ...next.nodeConfig, verifyCmd } };
  }
  return next;
}

/**
 * Bring every flow in `savedWorkflows` up to date. `changed:true` entries carry
 * a new graph the caller should save; the rest are returned untouched.
 */
export function healStaleTemplateClones(
  savedWorkflows: Workflow[],
): HealResult[] {
  return savedWorkflows.map((wf) => {
    const tplById = sourceTemplate(wf);
    const cards = wf.graph.cards.map((c) => healCard(c, tplById?.get(c.id)));
    const changed = cards.some((c, i) => c !== wf.graph.cards[i]);
    return {
      workflow: changed ? { ...wf, graph: { ...wf.graph, cards } } : wf,
      changed,
    };
  });
}
