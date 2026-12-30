import { NodeModelSelect } from "../NodeModelSelect";
import { VerifyCommandField } from "../VerifyCommandField";
import { clampInt, type NodeFieldsProps } from "./fields";

/** Write, judge and revise: how often, how strict, and what the judge looks at. */
export function CriticFields({ config, models, patch }: NodeFieldsProps) {
  return (
    <>
      <div
        style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}
      >
        <label>
          <span>Max iterations (1–6)</span>
          <input
            type="number"
            min={1}
            max={6}
            step={1}
            placeholder="3"
            value={config.maxIters ?? ""}
            onChange={(e) => patch({ maxIters: clampInt(e.target.value, 1, 6) })}
          />
        </label>
        <label>
          <span>Pass score (0–100)</span>
          <input
            type="number"
            min={0}
            max={100}
            step={1}
            placeholder="80"
            value={config.passThreshold ?? ""}
            onChange={(e) =>
              patch({ passThreshold: clampInt(e.target.value, 0, 100) })
            }
          />
        </label>
      </div>
      <label>
        <span>Critic instruction (optional)</span>
        <textarea
          rows={2}
          placeholder="How the critic should judge + score the draft."
          value={config.criticPrompt ?? ""}
          onChange={(e) => patch({ criticPrompt: e.target.value || null })}
        />
      </label>
      <NodeModelSelect
        label="Critic model (optional)"
        models={models}
        model={config.criticModel ?? null}
        backend={config.criticBackend ?? null}
        onChange={(m, b) => patch({ criticModel: m, criticBackend: b })}
      />
      <label>
        <span>Critic system prompt (optional)</span>
        <textarea
          rows={2}
          placeholder="Persona for the critique pass only. Blank = inherit this card's persona."
          value={config.criticSystemPrompt ?? ""}
          onChange={(e) =>
            patch({ criticSystemPrompt: e.target.value || null })
          }
        />
      </label>
      <VerifyCommandField
        value={config.verifyCmd}
        onChange={(verifyCmd) => patch({ verifyCmd })}
      />
      <small
        className="wf-field-hint"
        style={{ color: "var(--danger, #d33)" }}
      >
        Runs as a REAL shell command on your machine before every critique
        that can still lead to a revision (all but the last) — exit code +
        output ground the critic's score. Needs
        auto-approve, like the run_shell tool; if the command cannot run,
        the card fails. Only set commands you would run yourself in a
        terminal.
      </small>
    </>
  );
}
