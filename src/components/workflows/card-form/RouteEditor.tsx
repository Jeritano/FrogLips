import { X } from "lucide-react";
import type { ModelEntry, WorkflowRoute } from "../../../types";
import { NodeModelSelect } from "./NodeModelSelect";

/** Add/remove/edit the candidate routes for a router node. */
export function RouteEditor({
  routes,
  models,
  presets,
  onChange,
}: {
  routes: WorkflowRoute[];
  models: ModelEntry[];
  presets: Array<{ id: string; name: string }>;
  onChange: (routes: WorkflowRoute[]) => void;
}) {
  const update = (i: number, p: Partial<WorkflowRoute>) =>
    onChange(routes.map((r, idx) => (idx === i ? { ...r, ...p } : r)));
  const remove = (i: number) => onChange(routes.filter((_, idx) => idx !== i));
  const add = () =>
    onChange([
      ...routes,
      { label: "", when: "", model: null, backend: null, preset: null },
    ]);

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <span>Routes</span>
      {routes.length === 0 && (
        <small className="wf-field-hint">
          No routes yet — add at least one so the classifier has somewhere to
          send the task.
        </small>
      )}
      {routes.map((r, i) => (
        <div
          key={i}
          style={{
            display: "grid",
            gap: 4,
            border: "1px solid var(--border-subtle)",
            borderRadius: 6,
            padding: 8,
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 2fr auto",
              gap: 6,
            }}
          >
            <input
              placeholder="label (e.g. code)"
              value={r.label}
              onChange={(e) => update(i, { label: e.target.value })}
            />
            <input
              placeholder="when… (e.g. task is about programming)"
              value={r.when}
              onChange={(e) => update(i, { when: e.target.value })}
            />
            <button
              type="button"
              className="wf-btn"
              onClick={() => remove(i)}
              title="Remove route"
            >
              <X size={14} />
            </button>
          </div>
          <div
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}
          >
            <NodeModelSelect
              label="Model"
              models={models}
              model={r.model ?? null}
              backend={r.backend ?? null}
              onChange={(m, b) => update(i, { model: m, backend: b })}
            />
            <label>
              <span>Role</span>
              <select
                value={r.preset ?? ""}
                onChange={(e) => update(i, { preset: e.target.value || null })}
              >
                <option value="">Inherit card role</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      ))}
      <button type="button" className="wf-btn" onClick={add}>
        + Add route
      </button>
    </div>
  );
}
