import { BranchPromptsInput } from "../BranchPromptsInput";
import { clampInt, type NodeFieldsProps } from "./fields";

/** The tasks that run at the same time, or how often the card's own task runs. */
export function ParallelFields({ config, patch }: NodeFieldsProps) {
  return (
    <>
      <label>
        <span>Branches (2–8)</span>
        <input
          type="number"
          min={2}
          max={8}
          step={1}
          placeholder="3"
          // Ignored when explicit branch prompts are set below (those define
          // the branch count); applies only to the identical-pass fallback.
          disabled={(config.branchPrompts ?? []).length > 0}
          value={config.members ?? ""}
          onChange={(e) => patch({ members: clampInt(e.target.value, 2, 8) })}
        />
      </label>
      <label>
        <span>Branch prompts (optional, one per line, up to 8)</span>
        <BranchPromptsInput
          rows={3}
          placeholder={
            "Leave blank to run the card task N identical times.\n" +
            "Or list one task per line — each runs as its own branch:\n" +
            "Summarize the document\nList the top risks"
          }
          // Persist as a string[] (one non-blank line per branch). Blank
          // textarea → clear the field so the card falls back to `members`.
          value={config.branchPrompts ?? []}
          onChange={(lines) =>
            patch({ branchPrompts: lines.length > 0 ? lines : null })
          }
        />
      </label>
      <small className="wf-field-hint">
        Branches run concurrently (bounded) against the card's model and
        their outputs are collected verbatim under per-branch headings — no
        synthesis pass. Use explicit branch prompts for genuinely different
        sub-tasks, or leave them blank for N independent attempts at the same
        task. Same-model fan-out is cheap on RAM — the model loads once
        (only the KV cache grows); for a model on this Mac, Settings →
        Backends → Concurrent local inference (1 by default) sets how many
        branch model calls run at once.
      </small>
    </>
  );
}
