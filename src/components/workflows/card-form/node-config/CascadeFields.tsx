import { NodeModelSelect } from "../NodeModelSelect";
import { clampInt, type NodeFieldsProps } from "./fields";

/** A cheap model first: when to ask a stronger one, and which. */
export function CascadeFields({ config, models, patch }: NodeFieldsProps) {
  return (
    <>
      <label>
        <span>Escalate if score below (0–100)</span>
        <input
          type="number"
          min={0}
          max={100}
          step={1}
          placeholder="70"
          value={config.passThreshold ?? ""}
          onChange={(e) =>
            patch({ passThreshold: clampInt(e.target.value, 0, 100) })
          }
        />
      </label>
      <NodeModelSelect
        label="Escalation model (stronger / :cloud)"
        models={models}
        model={config.escalateModel ?? null}
        backend={config.escalateBackend ?? null}
        onChange={(m, b) => patch({ escalateModel: m, escalateBackend: b })}
      />
      <NodeModelSelect
        label="Scorer model (optional)"
        models={models}
        model={config.criticModel ?? null}
        backend={config.criticBackend ?? null}
        onChange={(m, b) => patch({ criticModel: m, criticBackend: b })}
      />
    </>
  );
}
