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

/** A model as its option reads: its name and where it runs. */
export function modelLabel(id: string, backend: string | null): string {
  if (!backend) return `${id} (pinned)`;
  return `${id} (${backend === "native" ? "built-in engine" : backend})`;
}

/** Whether the list has this model on this backend. */
export function isListed(
  models: ModelEntry[],
  id: string,
  backend: string | null,
): boolean {
  return models.some(
    (m) => m.id === id && (!backend || m.backend === backend),
  );
}
