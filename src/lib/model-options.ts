import type { ModelOptions } from "../types";

/**
 * The user's choices per model (context size, thinking), kept in the settings
 * and handed over here by the settings store, so every place that starts a
 * model reads the same ones: chat, agent, helpers, Compare, Table, Flows.
 */
let options: Record<string, ModelOptions> = {};

export function setModelOptions(
  next: Record<string, ModelOptions> | null | undefined,
): void {
  options = next ?? {};
}

/** The key of a model in `model_options`. */
export const modelKey = (backend: string, model: string) =>
  `${backend}:${model}`;

export function modelOptions(backend: string, model: string): ModelOptions {
  return options[modelKey(backend, model)] ?? {};
}

/** `saved` with one model's choices changed; a model left at its defaults
 *  takes no room. */
export function withModelOptions(
  saved: Record<string, ModelOptions> | null | undefined,
  backend: string,
  model: string,
  patch: ModelOptions,
): Record<string, ModelOptions> {
  const key = modelKey(backend, model);
  const { [key]: before, ...others } = saved ?? {};
  const merged = { ...before, ...patch };
  const next: ModelOptions = {};
  if (merged.context_tokens) next.context_tokens = merged.context_tokens;
  if (merged.thinking) next.thinking = merged.thinking;
  return Object.keys(next).length > 0 ? { ...others, [key]: next } : others;
}

/** What Ollama's `think` gets for this model: undefined leaves the model to
 *  its own default. */
export function ollamaThink(model: string): false | string | undefined {
  const level = modelOptions("ollama", model).thinking;
  return level === "off" ? false : (level ?? undefined);
}

/** The same choice for a model MLX runs, as its chat template takes it. */
export function mlxThinking(
  model: string,
): { enable_thinking: boolean; reasoning_effort?: string } | undefined {
  const level = modelOptions("mlx", model).thinking;
  if (!level) return undefined;
  return level === "off"
    ? { enable_thinking: false }
    : { enable_thinking: true, reasoning_effort: level };
}
