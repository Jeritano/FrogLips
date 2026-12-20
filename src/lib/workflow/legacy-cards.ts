/* ── Cards saved by older versions ───────────────────────────────────────────
 *
 * Templates are copied into the user's flows, so a fixed template does not reach
 * existing copies. These rules apply to any saved or imported card at run time;
 * the Flows page also writes them back (see heal-templates.ts). They may only
 * restrict a card, never give it more.
 */

import type { WorkflowCard } from "../../types";
import { PASSWORD_CHECKUP } from "./templates";

/** Asked after an authorization card that carries no question of its own. */
export const DEFAULT_GATE_QUESTION =
  "Do you own everything this flow will check, or have written permission to test it?";

/** The yes/no question that must be answered after `card`, or null. */
export function gateQuestion(card: WorkflowCard): string | null {
  const cfg = card.nodeConfig;
  if (cfg?.confirmBeforeNext) return cfg.confirmBeforeNext;
  return cfg?.haltWhen?.key === "authorized" ? DEFAULT_GATE_QUESTION : null;
}

/** Wording of the retired card that asked the user to type a password. */
const ASKS_FOR_PASSWORD =
  /only if the user explicitly provides a password to test/i;

/** Swap a retired card for its current replacement. The card keeps its id,
 *  place and model; it loses tools and auto-approve. */
export function replaceRetiredCard(card: WorkflowCard): WorkflowCard {
  if (!ASKS_FOR_PASSWORD.test(card.prompt)) return card;
  return {
    ...card,
    ...PASSWORD_CHECKUP,
    tools: [...PASSWORD_CHECKUP.tools],
    unattended: false,
  };
}
