import type { ServerStatus, WorkflowCard } from "../../types";
import { logDiag } from "../diagnostics";
import { api } from "../tauri-api";
import { assertCardsReviewed } from "./review";
import { cardModelToStart } from "./card-preload";
import { resolveModelLocality } from "../model-locality-resolve";

/**
 * Bring up the local models a run pins, best-effort: a start failure is logged
 * and the run still goes ahead (the daemon may auto-load). Loading a model can
 * run code that ships with it, so nothing is started unless every card passed
 * review.
 */
export async function preloadCardModels(
  cards: readonly WorkflowCard[],
  opts: {
    getStatus: () => ServerStatus | null;
    signal?: AbortSignal;
    onLoaded?: (model: string) => void | Promise<void>;
  },
): Promise<void> {
  assertCardsReviewed(cards);
  const seen = new Set<string>();
  for (const card of cards) {
    if (opts.signal?.aborted) return;
    const model = card.model;
    if (!model || seen.has(model)) continue;
    seen.add(model);
    // Cloud models are never started (that would make one the chat's active
    // model), and a running Ollama daemon loads a card's model on demand.
    await resolveModelLocality(card.backend ?? "ollama", model);
    const target = cardModelToStart(card, opts.getStatus());
    if (!target) continue;
    const backend = target.backend;
    try {
      if (backend === "native") await api.nativeLoadModel(model);
      else await api.startServer(model, backend);
      await opts.onLoaded?.(model);
    } catch (e) {
      logDiag({
        level: "info",
        source: "workflows",
        message: `could not preload ${model} (${backend}); continuing`,
        detail: e,
      });
    }
  }
}
