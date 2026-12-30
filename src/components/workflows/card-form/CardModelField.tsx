import type { ModelEntry, WorkflowCard } from "../../../types";
import { findModelBackend } from "./models";
import type { ModelsState } from "./useInstalledModels";

interface Props {
  model: WorkflowCard["model"];
  backend: WorkflowCard["backend"];
  models: ModelEntry[];
  modelsState: ModelsState;
  onChange: (pick: Partial<Pick<WorkflowCard, "model" | "backend">>) => void;
}

/** The model the card runs with; none = the system default. */
export function CardModelField({
  model,
  backend,
  models,
  modelsState,
  onChange,
}: Props) {
  return (
    <label className="wf-field">
      <span>Model</span>
      <select
        // Option values are encoded as `${backend}::${id}` so picking a model
        // also pins its backend in one step. The `::` separator avoids the `:`
        // used inside Ollama tag suffixes (e.g. `model:q4_K`, `model:cloud`).
        value={
          model
            ? `${backend ?? findModelBackend(models, model) ?? ""}::${model}`
            : ""
        }
        onChange={(e) => {
          const v = e.target.value;
          if (v === "") {
            // "System default" — clear both pins; runtime falls back.
            onChange({ model: null, backend: null });
            return;
          }
          const sep = v.indexOf("::");
          if (sep < 0) {
            // Defensive: a malformed value shouldn't corrupt the card. Just
            // accept it as a model id and leave backend untouched.
            onChange({ model: v });
            return;
          }
          onChange({
            model: v.slice(sep + 2),
            backend: v.slice(0, sep) || null,
          });
        }}
        disabled={modelsState === "loading"}
      >
        <option value="">
          {modelsState === "loading"
            ? "Loading models…"
            : modelsState === "error"
              ? "System default (model list failed to load)"
              : "System default"}
        </option>
        {models.map((m) => (
          <option
            key={`${m.backend}::${m.id}`}
            value={`${m.backend}::${m.id}`}
          >
            {m.id} ({m.backend})
          </option>
        ))}
        {/* Keep a pinned model selectable even if it's no longer in
            the installed list (e.g. a `*:cloud` tag, an MLX model
            that was deleted, or a Novita-only model on a feature
            branch). Encode with the card's existing backend so save
            is non-destructive. */}
        {model && !models.some((m) => m.id === model) && (
          <option value={`${backend ?? ""}::${model}`}>
            {model}
            {backend ? ` (${backend})` : " (pinned)"}
          </option>
        )}
      </select>
      {modelsState === "error" && (
        <small
          className="wf-field-hint"
          style={{ color: "var(--danger, #d33)" }}
        >
          Could not load the installed-models list. Check that Ollama is
          running and MLX is set up, then reopen this dialog.
        </small>
      )}
    </label>
  );
}
