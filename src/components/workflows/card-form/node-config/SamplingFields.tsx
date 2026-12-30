import { NodeModelSelect } from "../NodeModelSelect";
import { clampInt, type NodeFieldsProps } from "./fields";

/** Several answers to one task: how many, and how they become one. */
export function SamplingFields({ nodeType, config, models, patch }: NodeFieldsProps) {
  return (
    <>
      <label>
        <span>{nodeType === "moa" ? "Proposers" : "Samples"} (2–8)</span>
        <input
          type="number"
          min={2}
          max={8}
          step={1}
          placeholder={nodeType === "moa" ? "3" : "5"}
          value={config.members ?? ""}
          onChange={(e) => patch({ members: clampInt(e.target.value, 2, 8) })}
        />
      </label>
      {nodeType === "consistency" && (
        <label>
          <span>Aggregate by</span>
          <select
            value={config.voteMode ?? "synth"}
            onChange={(e) =>
              patch({ voteMode: e.target.value as "synth" | "vote" })
            }
          >
            <option value="synth">Merge (synthesize)</option>
            <option value="vote">Majority vote</option>
          </select>
        </label>
      )}
      <label>
        <span>Synthesis instruction (optional)</span>
        <textarea
          rows={2}
          placeholder="How to merge the proposals into one answer."
          value={config.synthPrompt ?? ""}
          onChange={(e) => patch({ synthPrompt: e.target.value || null })}
        />
      </label>
      <NodeModelSelect
        label="Synthesis model (optional)"
        models={models}
        model={config.synthModel ?? null}
        backend={config.synthBackend ?? null}
        onChange={(m, b) => patch({ synthModel: m, synthBackend: b })}
      />
      <small className="wf-field-hint">
        The {nodeType === "moa" ? "proposers" : "samples"} run in parallel
        against the card's model; for a model on this Mac, Settings →
        Backends → Concurrent local inference (1 by default) sets how many
        of their model calls run at once. Same-model fan-out is cheap on
        RAM — the model loads once (only the KV cache grows). Choosing a{" "}
        <em>different</em> synthesis model
        loads a second model, so leave it blank on a memory-tight machine.
      </small>
    </>
  );
}
