import type { ModelEntry } from "../../../types";

/**
 * Look up a model's backend by id, for a card that names a model but no
 * backend: picking the model alone implies where it runs. Returns null if the
 * model isn't installed locally (e.g. a `*:cloud` Ollama tag or a model the
 * user typed via DB edit).
 */
export function findModelBackend(
  models: ModelEntry[],
  id: string,
): string | null {
  const hit = models.find((m) => m.id === id);
  return hit ? hit.backend : null;
}
