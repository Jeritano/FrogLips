/* ── Card text a model reads ─────────────────────────────────────────────────
 *
 * Every field of a card that becomes model input or a question shown during
 * a run: its name, instructions and system prompt, and the node prompts,
 * route conditions, branch tasks and the yes/no question. The shared
 * hidden-character rule is applied to all of them on import and again when a
 * run starts, so a model only ever reads what the card shows. The verify
 * command is not rewritten: it is refused until it is one line of visible text.
 */

import type { WorkflowCard, WorkflowNodeConfig } from "../../types";
import { countHiddenChars, stripHiddenChars } from "../hidden-text";

/** Maps one field's text; `label` names the field for a reviewer. */
type TextMap = (text: string, label: string) => string;

const NODE_PROMPTS = [
  ["synthPrompt", "Combining instructions"],
  ["criticPrompt", "Critic instructions"],
  ["criticSystemPrompt", "Critic system prompt"],
  ["confirmBeforeNext", "Question before the next card"],
] as const;

function mapNodeConfig(cfg: WorkflowNodeConfig, f: TextMap): WorkflowNodeConfig {
  const out: WorkflowNodeConfig = { ...cfg };
  for (const [key, label] of NODE_PROMPTS) {
    const v = cfg[key];
    if (typeof v === "string") out[key] = f(v, label);
  }
  if (Array.isArray(cfg.branchPrompts)) {
    out.branchPrompts = cfg.branchPrompts.map((p, i) => f(p, `Branch ${i + 1} task`));
  }
  if (Array.isArray(cfg.routes)) {
    out.routes = cfg.routes.map((r, i) => ({
      ...r,
      label: f(r.label, `Route ${i + 1} label`),
      when: f(r.when, `Route ${i + 1} condition`),
    }));
  }
  return out;
}

function mapCardText(card: WorkflowCard, f: TextMap): WorkflowCard {
  return {
    ...card,
    name: f(card.name, "Name"),
    prompt: f(card.prompt, "Instructions"),
    ...(typeof card.systemPrompt === "string"
      ? { systemPrompt: f(card.systemPrompt, "System prompt") }
      : {}),
    ...(card.nodeConfig ? { nodeConfig: mapNodeConfig(card.nodeConfig, f) } : {}),
  };
}

/** The card's model-facing fields that hold hidden characters, as written. */
export function fieldsWithHiddenChars(
  card: WorkflowCard,
): { label: string; text: string; count: number }[] {
  const out: { label: string; text: string; count: number }[] = [];
  mapCardText(card, (text, label) => {
    const count = countHiddenChars(text);
    if (count > 0) out.push({ label, text, count });
    return text;
  });
  return out;
}

/** How many hidden characters the card's model-facing text holds. */
export function hiddenCharsInCard(card: WorkflowCard): number {
  return fieldsWithHiddenChars(card).reduce((n, f) => n + f.count, 0);
}

/** The card with hidden characters removed from its model-facing text; the
 *  same object when there were none. */
export function withVisibleText(card: WorkflowCard): WorkflowCard {
  return hiddenCharsInCard(card) === 0 ? card : mapCardText(card, (t) => stripHiddenChars(t));
}
