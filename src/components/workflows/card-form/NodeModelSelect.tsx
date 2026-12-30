import type { ModelEntry } from "../../../types";
import { findModelBackend, isListed, modelLabel } from "./models";

/** Model dropdown that pins backend alongside the id (backend::id encoding),
 *  matching the main Model picker. Empty = inherit the card's model. */
export function NodeModelSelect({
  label,
  models,
  model,
  backend,
  onChange,
}: {
  label: string;
  models: ModelEntry[];
  model: string | null;
  backend: string | null;
  onChange: (model: string | null, backend: string | null) => void;
}) {
  const value = model
    ? `${backend ?? findModelBackend(models, model) ?? ""}::${model}`
    : "";
  return (
    <label>
      <span>{label}</span>
      <select
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "") {
            onChange(null, null);
            return;
          }
          const sep = v.indexOf("::");
          if (sep < 0) {
            onChange(v, null);
            return;
          }
          onChange(v.slice(sep + 2), v.slice(0, sep) || null);
        }}
      >
        <option value="">Inherit card model</option>
        {models.map((m) => (
          <option key={`${m.backend}::${m.id}`} value={`${m.backend}::${m.id}`}>
            {modelLabel(m.id, m.backend)}
          </option>
        ))}
        {model && !isListed(models, model, backend) && (
          <option value={`${backend ?? ""}::${model}`}>
            {modelLabel(model, backend)}
          </option>
        )}
      </select>
    </label>
  );
}
