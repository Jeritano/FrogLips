/* Asking the app where an Ollama model runs. Kept apart from model-locality so
 * windows that never ask do not load it. */

import { api } from "./tauri-api";
import {
  forgetOllamaLocal,
  isOllamaCloudTag,
  normalizeOllamaName,
  ollamaLocality,
  recordOllamaLocality,
} from "./model-locality";

/** Freshly asked answers are reused for this long, while still on record. */
const LOCALITY_FRESH_MS = 5_000;
const asked = new Map<string, { at: number; remote: boolean }>();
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
  const prev = asked.get(k);
  if (
    prev &&
    Date.now() - prev.at < LOCALITY_FRESH_MS &&
    ollamaLocality(model) === (prev.remote ? "remote" : "local")
  ) {
    return;
  }
  const pending = inFlight.get(k);
  if (pending) return pending;
  const p = (async () => {
    try {
      const meta = await api.modelMetadata(model, "ollama");
      if (typeof meta?.remote === "boolean") {
        recordOllamaLocality(model, meta.remote);
        asked.set(k, { at: Date.now(), remote: meta.remote });
      } else {
        asked.delete(k);
        forgetOllamaLocal(model);
      }
    } catch {
      asked.delete(k);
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
  asked.clear();
  inFlight.clear();
}
