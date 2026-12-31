import { useEffect, useState } from "react";
import {
  useSettingsFieldOptional,
  useUpdateSettingsOptional,
} from "../contexts/SettingsContext";
import { formatContextTokens } from "../lib/model-capabilities";
import {
  defaultWindowTokens,
  fitOllamaWindow,
  isHosted,
  modelDetails,
  prefetchContextLength,
  windowTokens,
} from "../lib/model-context-lookup";
import { modelKey, withModelOptions } from "../lib/model-options";
import type { ModelOptions } from "../types";

/** 8K to 1M, doubling. */
const SIZES = [13, 14, 15, 16, 17, 18, 19, 20].map((n) => 2 ** n);
/** Above this a model on this Mac needs a warning. */
const LARGE = 131_072;

/** The sizes to offer: the usual ones the model can hold, its own maximum,
 *  and the size it has now. */
export function contextSizes(max: number, ...also: number[]): number[] {
  const all = [...SIZES.filter((n) => n < max), max, ...also];
  return [...new Set(all)].filter((n) => n <= max).sort((a, b) => a - b);
}

/** The thinking choices besides leaving the model to itself. */
export function thinkingChoices(
  levels: string[],
  canSwitchOff: boolean,
): string[] {
  return !canSwitchOff || levels.includes("off") ? levels : ["off", ...levels];
}

export function thinkingLabel(level: string, levels: string[]): string {
  if (level === levels[levels.length - 1] && level !== "off") return "Full";
  return level.charAt(0).toUpperCase() + level.slice(1);
}

interface Props {
  backend: string;
  model: string;
  /** The model's engine runs: one that said nothing before is asked again. */
  running?: boolean;
}

/**
 * How much the picked model may hold in mind, and how long it thinks. Saved
 * for that model and used wherever it runs, from the next message on.
 */
export function ModelOptionsPicker({ backend, model, running }: Props) {
  const saved = useSettingsFieldOptional((s) => s?.model_options);
  const updateSettings = useUpdateSettingsOptional();
  const [failed, setFailed] = useState<string | null>(null);

  const [, setAsked] = useState(0);
  useEffect(() => {
    let gone = false;
    void prefetchContextLength(model, { backend }).then(() => {
      if (!gone) setAsked((n) => n + 1);
    });
    return () => {
      gone = true;
    };
  }, [backend, model, running]);

  const details = modelDetails(model, backend);
  if (!details) return null;
  const mine = saved?.[modelKey(backend, model)] ?? {};
  const hosted = isHosted(model, backend);
  const usual = defaultWindowTokens(model, backend);
  const sizes = contextSizes(details.max, usual, mine.context_tokens ?? usual);
  // Ollama can switch thinking off for any model it runs here.
  const levels = thinkingChoices(
    details.levels,
    backend === "ollama" && !hosted,
  );

  const change = async (patch: ModelOptions) => {
    setFailed(null);
    try {
      await updateSettings({
        model_options: withModelOptions(saved, backend, model, patch),
      });
      if (backend === "ollama" && "context_tokens" in patch) {
        // A larger window than needed would keep its memory until the model is
        // next unloaded.
        void fitOllamaWindow(model, windowTokens(model, backend), true);
      }
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };

  const large = !hosted && (mine.context_tokens ?? 0) > LARGE;
  return (
    <>
      {sizes.length > 1 && (
        <select
          data-testid="context-size-select"
          className="model-option-select"
          aria-label="Context size"
          title={
            "Context size: how much of the conversation, files and results the model can hold at once." +
            (hosted
              ? " Every message sends the conversation again, so a larger size can cost more."
              : " A larger size takes more memory, and a long conversation takes longer to read.")
          }
          value={mine.context_tokens ?? ""}
          onChange={(e) =>
            void change({ context_tokens: Number(e.target.value) || null })
          }
        >
          <option value="">
            Context: {formatContextTokens(usual)} (default)
          </option>
          {sizes
            .filter((n) => n !== usual || n === mine.context_tokens)
            .map((n) => (
              <option key={n} value={n}>
                Context: {formatContextTokens(n)}
              </option>
            ))}
        </select>
      )}
      {details.thinks && levels.length > 0 && (
        <select
          data-testid="thinking-select"
          className="model-option-select"
          aria-label="Thinking"
          title="How long the model thinks before it answers. Less is faster; more can help with hard problems."
          value={mine.thinking ?? ""}
          onChange={(e) => void change({ thinking: e.target.value || null })}
        >
          <option value="">
            Thinking:{" "}
            {details.level ? thinkingLabel(details.level, details.levels) : "On"}{" "}
            (default)
          </option>
          {levels
            .filter((l) => l !== details.level || l === mine.thinking)
            .map((l) => (
              <option key={l} value={l}>
                Thinking: {thinkingLabel(l, details.levels)}
              </option>
            ))}
        </select>
      )}
      {large && (
        <span
          className="cap-badge is-caution"
          data-testid="context-size-warning"
          title="This much context takes many gigabytes of memory on top of the model, and reading a conversation that fills it can take many minutes. If the Mac gets slow, choose a smaller size."
        >
          Large: more memory, slower
        </span>
      )}
      {failed && (
        <span className="cap-badge is-caution" role="alert">
          Could not save: {failed}
        </span>
      )}
    </>
  );
}
