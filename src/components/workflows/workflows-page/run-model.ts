import type { RunWorkflowOptions } from "../../../lib/workflow";
import type { ServerStatus, WorkflowCard } from "../../../types";

/**
 * The model and backend a run started from this page falls back to.
 *
 * No `requestConfirmation` is among the options: approval is owned by the
 * per-card `unattended` checkbox. Cards with the box checked approve their own
 * tool calls; cards without it fall through to the runner's default deny-all
 * gate, which refuses every dangerous tool without ever opening a window. The
 * one exception, tools only a person may approve, are asked about by the run
 * provider.
 */
export function loadedModelOptions(status: ServerStatus | null) {
  return {
    // Cards with their own `model` ignore this; cards without one use it.
    model: status?.model ?? "",
    defaultBackend:
      (status?.backend as RunWorkflowOptions["defaultBackend"]) ?? undefined,
    serverStatus: status,
  };
}

/**
 * What to tell the user when a card has no model to run on, or null.
 *
 * A card needs the loaded chat model only when its own `model` is unset. The
 * Ollama daemon runs `*:cloud` models without a local server, and
 * `preloadCardModels` brings up the right server for a local one.
 */
export function missingModelMessage(
  cards: WorkflowCard[],
  status: ServerStatus | null,
): string | null {
  const missing = cards.filter((c) => !c.model);
  if (missing.length === 0 || status?.model) return null;
  const names = missing
    .map((c) => c.name || c.id)
    .slice(0, 3)
    .join(", ");
  const more = missing.length > 3 ? ` (+${missing.length - 3} more)` : "";
  return `Load a model first — ${missing.length} card(s) without a model assignment: ${names}${more}. Either assign a model to each card via Edit, or load a default in the chat picker.`;
}
