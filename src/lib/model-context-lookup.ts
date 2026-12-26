import type { ServerStatus } from "../types";
import { modelContextTokens } from "./agent-loop/context-manager";
import { isCloudModel, isOllamaCloudModel } from "./model-locality";
import { api } from "./tauri-api";

/**
 * How many tokens a model can hold, as its backend reports it: Ollama, the
 * `config.json` of an MLX or built-in model, the OpenRouter catalogue, or a
 * custom server's model list. The name heuristic of `context-manager.ts` is
 * the fallback.
 */

/** Cache: `${backend}:${modelId}` -> reported tokens. */
const cache = new Map<string, number>();
/** Models whose backend gave no size -> when to ask again. */
const unknownUntil = new Map<string, number>();
const UNKNOWN_TTL_MS = 5 * 60_000;

/** Custom entries are keyed by the backend's id, whose model can be edited. */
export function forgetCustomContextLengths(): void {
  for (const m of [cache, unknownUntil]) {
    for (const k of m.keys()) if (k.startsWith("custom:")) m.delete(k);
  }
}

function key(model: string, backend: string): string {
  return `${backend}:${model}`;
}

/** The reported size if it is known already, else the heuristic. For render. */
export function resolveContextTokens(
  model: string | null | undefined,
  status: Pick<ServerStatus, "backend"> | null,
): number {
  if (!model) return modelContextTokens(model);
  return (
    reportedContextTokens(model, status?.backend ?? "") ??
    modelContextTokens(model)
  );
}

/** The size a backend reported, if it was asked and said one. */
export function reportedContextTokens(
  model: string,
  backend: string,
): number | undefined {
  return cache.get(key(model, backend));
}

/** Ask the backend; null when it does not say. An answer is kept; "no size"
 *  only for a while, and a failed call not at all. */
export async function prefetchContextLength(
  model: string | null | undefined,
  status: Pick<ServerStatus, "backend"> | null,
): Promise<number | null> {
  if (!model || !status?.backend) return null;
  const k = key(model, status.backend);
  const known = cache.get(k);
  if (known) return known;
  if (Date.now() < (unknownUntil.get(k) ?? 0)) return null;
  try {
    const n = (await api.modelMetadata(model, status.backend))?.context_length;
    if (typeof n !== "number" || n <= 0) {
      unknownUntil.set(k, Date.now() + UNKNOWN_TTL_MS);
      return null;
    }
    cache.set(k, n);
    return n;
  } catch {
    return null;
  }
}

/** A larger window would take too much of this Mac's memory. */
const LOCAL_CEILING = 65_536;
/** Each turn sends the conversation again, and hosted models charge for it. */
const HOSTED_CEILING = 131_072;
/** A hosted model whose server gives no size; few are smaller. */
const HOSTED_UNKNOWN = 32_768;

/**
 * The window one run works with: its messages are fitted into it, and for a
 * model Ollama runs on this Mac it is also the `num_ctx` of every request.
 * Undefined when nothing better than the name heuristic is known.
 */
export async function runContextTokens(
  model: string,
  backend: string | undefined,
): Promise<number | undefined> {
  const on = backend ?? "ollama";
  const reported = await prefetchContextLength(model, {
    backend: on as ServerStatus["backend"],
  });
  if (on === "openrouter" || (on === "ollama" && isOllamaCloudModel(model))) {
    return Math.min(
      reported ?? Math.max(modelContextTokens(model), HOSTED_UNKNOWN),
      HOSTED_CEILING,
    );
  }
  if (on === "custom") {
    // `model` is the backend's id; its settings name the model.
    const name = reported
      ? null
      : (await api.settingsGet().catch(() => null))?.custom_backends?.find(
          (b) => b.id === model,
        )?.model;
    const guess = Math.max(
      modelContextTokens(name),
      isCloudModel(on, model) ? HOSTED_UNKNOWN : 0,
    );
    return Math.min(reported ?? guess, HOSTED_CEILING);
  }
  if (on === "ollama") {
    return Math.min(reported ?? modelContextTokens(model), LOCAL_CEILING);
  }
  return reported == null ? undefined : Math.min(reported, LOCAL_CEILING);
}
