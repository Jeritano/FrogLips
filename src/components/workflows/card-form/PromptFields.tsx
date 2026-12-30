import type { WorkflowCard } from "../../../types";
import { HiddenCharsNote } from "./HiddenCharsNote";
import type { SetField } from "./useCardDraft";

/**
 * The system prompt and the instructions, both collapsible to tame the form's
 * vertical sprawl. The system prompt starts collapsed, as most cards leave it
 * blank; a "• set" hint on its summary shows when it carries content so it's
 * not silently hidden. The instructions start open.
 */
export function PromptFields({
  draft,
  set,
}: {
  draft: WorkflowCard;
  set: SetField;
}) {
  return (
    <>
      <details className="wf-field wf-collapse">
        <summary className="wf-collapse-summary">
          <span>System prompt (optional)</span>
          {(draft.systemPrompt ?? "").trim() !== "" && (
            <span
              className="wf-collapse-badge"
              title="This card has a custom system prompt"
            >
              • set
            </span>
          )}
        </summary>
        <div className="wf-collapse-body">
          <textarea
            value={draft.systemPrompt ?? ""}
            onChange={(e) =>
              set(
                "systemPrompt",
                e.target.value === "" ? null : e.target.value,
              )
            }
            rows={3}
            placeholder="Persona, constraints, output format. Leave blank to inherit from Role."
            maxLength={16_384}
          />
          <small className="wf-field-hint">
            Overrides the Role's system prompt for THIS card only. Use it
            to give one agent a different persona, output format, or hard
            constraints without making a new Role. Blank = use the Role's
            default.
          </small>
          <HiddenCharsNote
            text={draft.systemPrompt}
            onRemove={(clean) => set("systemPrompt", clean === "" ? null : clean)}
          />
        </div>
      </details>
      <details className="wf-field wf-collapse" open>
        <summary className="wf-collapse-summary">
          <span>Instructions</span>
        </summary>
        <div className="wf-collapse-body">
          <textarea
            value={draft.prompt}
            onChange={(e) => set("prompt", e.target.value)}
            rows={4}
            placeholder="What should this agent do? (sent as the user message)"
          />
          <HiddenCharsNote
            text={draft.prompt}
            onRemove={(clean) => set("prompt", clean)}
          />
        </div>
      </details>
    </>
  );
}
