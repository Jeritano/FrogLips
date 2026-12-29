import type { ServerStatus } from "../types";
import { modelContextTokens } from "./agent-loop/context-manager";
import { isCloudModel, isOllamaCloudModel } from "./model-locality";
import { logDiag } from "./diagnostics";
import { modelKey, modelOptions } from "./model-options";
import { api } from "./tauri-api";

/**
 * How many tokens a model can hold, as its backend reports it: Ollama, the
 * `config.json` of an MLX or built-in model, the OpenRouter catalogue, or a
 * custom server's model list. The name heuristic of `context-manager.ts` is
 * the fallback.
 */

/** What a backend says about a model. */
export interface ModelDetails {
  /** Tokens it runs with unless told otherwise. */
  context: number;
  /** The most tokens it can hold. */
  max: number;
  /** It can think before it answers. */
  thinks: boolean;
  /** The thinking levels it offers, weakest first; "off" when it lists that. */
  levels: string[];
  /** The level it uses by itself, when it says so. */
  level: string | null;
}

/** Cache: `${backend}:${modelId}` -> what the backend said. */
const cache = new Map<string, ModelDetails>();
/** Models whose backend gave no size -> when to ask again. */
const unknownUntil = new Map<string, number>();
const UNKNOWN_TTL_MS = 5 * 60_000;
/** Ollama says nothing until it runs, which is soon after the app starts. */
const OLLAMA_UNKNOWN_TTL_MS = 3_000;

/** Custom entries are keyed by the backend's id, whose model can be edited. */
export function forgetCustomContextLengths(): void {
  for (const m of [cache, unknownUntil]) {
    for (const k of m.keys()) if (k.startsWith("custom:")) m.delete(k);
  }
}

/** What the backend said about a model, if it was asked. For render. */
export function modelDetails(
  model: string,
  backend: string,
): ModelDetails | undefined {
  return cache.get(modelKey(backend, model));
}

/** The size a backend reported, if it was asked and said one. */
export function reportedContextTokens(
  model: string,
  backend: string,
): number | undefined {
  return modelDetails(model, backend)?.context;
}

/** Ask the backend; null when it does not say. An answer is kept; "no size"
 *  only for a while, and a failed call not at all. */
export async function prefetchContextLength(
  model: string | null | undefined,
  status: Pick<ServerStatus, "backend"> | null,
): Promise<number | null> {
  if (!model || !status?.backend) return null;
  const k = modelKey(status.backend, model);
  const known = cache.get(k);
  if (known) return known.context;
  if (Date.now() < (unknownUntil.get(k) ?? 0)) return null;
  try {
    const said = await api.modelMetadata(model, status.backend);
    const n = said?.context_length;
    if (typeof n !== "number" || n <= 0) {
      const wait =
        status.backend === "ollama" ? OLLAMA_UNKNOWN_TTL_MS : UNKNOWN_TTL_MS;
      unknownUntil.set(k, Date.now() + wait);
      return null;
    }
    cache.set(k, {
      context: n,
      max: Math.max(n, said.max_context ?? 0),
      thinks: said.thinks === true,
      levels: said.thinking_levels ?? [],
      level: said.thinking_default ?? null,
    });
    return n;
  } catch {
    return null;
  }
}

/** The size a model on this Mac gets unless the user chose one: a larger one
 *  takes more memory, and longer to read. */
const LOCAL_DEFAULT = 65_536;
/** Each turn sends the conversation again, and hosted models charge for it. */
const HOSTED_DEFAULT = 131_072;
/** A hosted model whose server gives no size; few are smaller. */
const HOSTED_UNKNOWN = 32_768;

/** Does it run on somebody else's machine? A model Ollama has not described
 *  yet counts as one on this Mac, which gets the smaller size. */
export const isHosted = (model: string, backend: string) =>
  backend === "openrouter" ||
  (backend === "ollama" && isOllamaCloudModel(model)) ||
  (backend === "custom" && isCloudModel(backend, model));

/** The size when the user chose none. `name` is the model's name when `model`
 *  is the id of a custom server. */
function defaultWindow(
  model: string,
  backend: string,
  name: string | null | undefined = model,
): number {
  const reported = reportedContextTokens(model, backend);
  const hosted = isHosted(model, backend);
  return Math.min(
    reported ?? Math.max(modelContextTokens(name), hosted ? HOSTED_UNKNOWN : 0),
    hosted || backend === "custom" ? HOSTED_DEFAULT : LOCAL_DEFAULT,
  );
}

/** The user's own size, never more than the model can hold. */
function chosenWindow(model: string, backend: string): number | undefined {
  const chosen = modelOptions(backend, model).context_tokens;
  if (!chosen) return undefined;
  return Math.min(chosen, modelDetails(model, backend)?.max ?? chosen);
}

/** The size a run with this model gets, as far as it is known now: the same
 *  number as {@link runContextTokens}. For render. */
export function windowTokens(
  model: string | null | undefined,
  backend: string | null | undefined,
): number {
  if (!model) return modelContextTokens(model);
  const on = backend || "ollama";
  return chosenWindow(model, on) ?? defaultWindow(model, on);
}

/** The size the model gets while the user has chosen none. */
export const defaultWindowTokens = (model: string, backend: string) =>
  defaultWindow(model, backend);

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
  const chosen = chosenWindow(model, on);
  if (chosen) return chosen;
  if (on === "custom" && !reported) {
    // `model` is the backend's id; its settings name the model.
    const servers = (await api.settingsGet().catch(() => null))?.custom_backends;
    return defaultWindow(model, on, servers?.find((b) => b.id === model)?.model);
  }
  if (!reported && (on === "mlx" || on === "native")) return undefined;
  return defaultWindow(model, on);
}

/** Tokens a second a slow Mac still reads. */
const SLOWEST_READING = 150;

/** How long to wait for the first sign of an answer to a request of this many
 *  characters: loading the model, and reading everything it was sent. */
export function firstAnswerMs(chars: number): number {
  return 300_000 + (chars / 4 / SLOWEST_READING) * 1000;
}

/**
 * Before a request with `tokens` as its window: some Ollama models keep the
 * window they were loaded with whatever a request says, and would drop the
 * start of a longer conversation. This unloads such a copy, so that the request
 * loads the model again with the window it needs. `exact` also lets go of a
 * larger window, to give its memory back.
 */
export async function fitOllamaWindow(
  model: string,
  tokens: number | undefined,
  exact = false,
): Promise<void> {
  if (!tokens || isOllamaCloudModel(model)) return;
  try {
    await api.ollamaFitWindow(model, tokens, exact);
  } catch (e) {
    logDiag({
      level: "warn",
      source: "model",
      message: "Could not check the context size the model is loaded with",
      detail: e,
    });
  }
}
