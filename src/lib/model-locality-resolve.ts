/* Asking the app where an Ollama model runs. Kept apart from model-locality so
 * windows that never ask do not load it. */

import { api } from "./tauri-api";
import {
  forgetOllamaLocal,
  isOllamaCloudTag,
  normalizeOllamaName,
  recordOllamaLocality,
} from "./model-locality";

/** Freshly asked answers are reused for this long. */
const LOCALITY_FRESH_MS = 5_000;
const askedAt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();

/**
 * Ask the app where an Ollama model runs (the daemon, else its stored
 * manifest) and record the answer. Other backends need no asking. Never
 * throws; when nothing can tell, an earlier "runs on this Mac" answer is
 * dropped (the name may now be another model), so the model counts as cloud.
 */
export async function resolveModelLocality(
  backend: string | null | undefined,
  model: string | null | undefined,
): Promise<void> {
  if (backend && backend !== "ollama") return;
  if (typeof model !== "string" || !model.trim() || isOllamaCloudTag(model)) return;
  const k = normalizeOllamaName(model);
  const at = askedAt.get(k);
  if (at !== undefined && Date.now() - at < LOCALITY_FRESH_MS) return;
  const pending = inFlight.get(k);
  if (pending) return pending;
  const p = (async () => {
    try {
      const meta = await api.modelMetadata(model, "ollama");
      if (typeof meta?.remote === "boolean") {
        recordOllamaLocality(model, meta.remote);
        askedAt.set(k, Date.now());
      } else {
        forgetOllamaLocal(model);
      }
    } catch {
      forgetOllamaLocal(model);
    } finally {
      inFlight.delete(k);
    }
  })();
  inFlight.set(k, p);
  return p;
}

/** Test-only: forget when each model was last asked about. */
export function __resetLocalityAsksForTests(): void {
  askedAt.clear();
  inFlight.clear();
}
