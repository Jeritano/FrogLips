import type { ServerStatus, WorkflowCard } from "../../types";
import { logDiag } from "../diagnostics";
import { api } from "../tauri-api";
import { assertCardsReviewed } from "./review";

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
    // Cloud (`:cloud`) models are daemon-routed and need no start.
    if (!model || model.endsWith(":cloud") || seen.has(model)) continue;
    seen.add(model);
    const status = opts.getStatus();
    if (status?.model === model && status.running) continue;
    const backend =
      card.backend === "native" ||
      card.backend === "mlx" ||
      card.backend === "ollama"
        ? card.backend
        : (status?.backend ?? "ollama");
    try {
      await api.startServer(model, backend);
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
