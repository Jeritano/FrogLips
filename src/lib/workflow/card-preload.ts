import type { ServerStatus, WorkflowCard } from "../../types";
import { isCloudModel, isOllamaCloudModel } from "../model-locality";

/**
 * Decide whether a flow card's pinned model needs `start_server` before the run,
 * and on which backend. Returns null when no start is needed or allowed.
 *
 * Guarantees: a cloud model, or an Ollama model not known to run on this Mac,
 * is never started (starting one would make it the chat's active model), and
 * an Ollama card never replaces a running Ollama model, because the daemon
 * loads the card's model on demand.
 */
export function cardModelToStart(
  card: Pick<WorkflowCard, "model" | "backend">,
  status: ServerStatus | null | undefined,
): { model: string; backend: "ollama" | "mlx" | "native" } | null {
  if (!card.model) return null;
  // A cloud tag only runs through Ollama, whatever backend is active now.
  if (isOllamaCloudModel(card.model)) return null;
  const backend =
    card.backend === "native" ||
    card.backend === "mlx" ||
    card.backend === "ollama"
      ? card.backend
      : status?.backend === "mlx" || status?.backend === "native"
        ? status.backend
        : "ollama";
  if (isCloudModel(backend, card.model)) return null;
  if (status?.running && status.model === card.model) return null;
  if (backend === "ollama" && status?.running && status.backend === "ollama") {
    return null;
  }
  return { model: card.model, backend };
}
