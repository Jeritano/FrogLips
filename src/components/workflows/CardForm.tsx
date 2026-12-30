import { useMemo, useRef } from "react";
import { X } from "lucide-react";
import { generateAgentName } from "../../lib/agent-name";
import { loadAllPresets } from "../../lib/agent-presets";
import { isBackdropClick } from "../../lib/backdrop";
import type { WorkspaceStatus } from "../../lib/tauri-api";
import { useModalA11y } from "../../lib/use-modal-a11y";
import { verifyCommandProblem } from "../../lib/workflow/command-text";
import {
  WORKFLOW_NODE_TYPES,
  type WorkflowCard,
  type WorkflowNodeType,
} from "../../types";
import { AdvancedFields } from "./card-form/AdvancedFields";
import { AutoApproveField } from "./card-form/AutoApproveField";
import { CardModelField } from "./card-form/CardModelField";
import { ColorField } from "./card-form/ColorField";
import { ModelParamsFields } from "./card-form/ModelParamsFields";
import { NodeConfigEditor } from "./card-form/NodeConfigEditor";
import { PromptFields } from "./card-form/PromptFields";
import { RetryFields } from "./card-form/RetryFields";
import { scheduleError, schedulePastWarning } from "./card-form/schedule";
import { SchedulePicker } from "./card-form/SchedulePicker";
import { TestCardSection, type TestCard } from "./card-form/TestCardSection";
import { ToolPicker } from "./card-form/ToolPicker";
import { useCardDraft } from "./card-form/useCardDraft";
import { useFlyTransition, type FormOrigin } from "./card-form/useFlyTransition";
import { useInstalledModels } from "./card-form/useInstalledModels";
import { CardApprovals, ReviewBanner } from "./CardSafety";

export type { FormOrigin };

const NO_CARDS: readonly WorkflowCard[] = [];

interface Props {
  card: WorkflowCard;
  /** Cards that run before this one. Their output can carry local data here. */
  upstream?: readonly WorkflowCard[];
  /** The live agent workspace; undefined = not known yet. */
  workspace?: WorkspaceStatus;
  origin: FormOrigin | null;
  /**
   * True when the form is creating a brand-new card. On save the card
   * materializes on the canvas (not in the deck), so the form fades out in
   * place instead of flying back to the deck origin.
   */
  isNew: boolean;
  onSave: (card: WorkflowCard) => void;
  onClose: () => void;
  /**
   * "Test this card" dry-run: runs the CURRENT draft in isolation. Optional so
   * the form still renders in contexts that don't wire a runner.
   */
  onTest?: TestCard;
}

/**
 * Centered card-shaped form for creating or editing one agent card. It flies
 * in from `origin` (the deck or the placed node) on open and flies back on
 * save/cancel.
 */
export function CardForm({
  card,
  upstream = NO_CARDS,
  workspace,
  origin,
  isNew,
  onSave,
  onClose,
  onTest,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  // `loadAllPresets()` reads localStorage + JSON.parses + validates the custom
  // preset blob — pure I/O that doesn't change while the form is open. Compute
  // it once on mount instead of on every keystroke-driven re-render.
  const presets = useMemo(() => loadAllPresets(), []);

  useModalA11y({ open: true, onClose, containerRef: ref });
  const installed = useInstalledModels();
  const {
    draft,
    set,
    patch,
    patchConfig,
    setTools,
    toggleTool,
    setSchedule,
    setUnattended,
  } = useCardDraft(card, installed, workspace);
  const { cardRef, flyStyle, stateClass, exit } = useFlyTransition(origin);

  const schedErr = scheduleError(draft.schedule ?? "");
  // Only a critic runs its verify command; it must be one line of visible text.
  const cmdErr =
    draft.nodeType === "critic"
      ? verifyCommandProblem(draft.nodeConfig?.verifyCmd?.trim())
      : null;
  const saveErr = schedErr ?? cmdErr;
  // Soft, non-blocking notice for a past one-shot `at` datetime — surfaced as a
  // hint, not the `wf-field-error` (which gates Save). A past one-shot just
  // fires once on the next scheduler tick.
  const schedWarn =
    schedErr == null ? schedulePastWarning(draft.schedule ?? "") : null;

  function handleSave() {
    if (saveErr != null) return;
    // New card materializes on the canvas: fade out in place so the motion
    // never implies the card went back into the deck.
    exit(() => onSave(draft), isNew ? "fade" : "fly");
  }

  function handleCancel() {
    exit(onClose, "fly");
  }

  return (
    <div
      className="wf-form-overlay"
      onClick={(e) => {
        if (isBackdropClick(e)) handleCancel();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Agent card"
    >
      <div
        className={`wf-form-card ${stateClass}`}
        ref={cardRef}
        style={flyStyle}
        data-testid="wf-card-form"
      >
        <div className="wf-form-inner" ref={ref}>
          <div className="wf-form-head">
            <span className="wf-form-title">
              {card.placed ? "Edit agent" : "New agent"}
            </span>
            <button
              type="button"
              className="wf-form-close"
              onClick={handleCancel}
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>
          <div className="wf-form-body">
            {draft.needsReview === true && (
              <ReviewBanner
                card={draft}
                presets={presets}
                upstream={upstream}
                workspace={workspace}
                onChange={patch}
              />
            )}
            <label className="wf-field">
              <span>Agent name</span>
              <div className="wf-name-row">
                <input
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="Agent name"
                />
                <button
                  type="button"
                  className="wf-reroll"
                  onClick={() => set("name", generateAgentName())}
                  title="Reroll name"
                  aria-label="Reroll name"
                >
                  🎲
                </button>
              </div>
            </label>
            <label className="wf-field">
              <span>Role</span>
              <select
                value={draft.preset}
                onChange={(e) => set("preset", e.target.value)}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="wf-field">
              <span>Node type</span>
              <select
                value={draft.nodeType ?? "agent"}
                onChange={(e) =>
                  set("nodeType", e.target.value as WorkflowNodeType)
                }
              >
                {WORKFLOW_NODE_TYPES.map((nt) => (
                  <option key={nt.value} value={nt.value}>
                    {nt.label}
                  </option>
                ))}
              </select>
              <small className="wf-field-hint">
                {
                  WORKFLOW_NODE_TYPES.find(
                    (nt) => nt.value === (draft.nodeType ?? "agent"),
                  )?.blurb
                }
              </small>
            </label>
            {draft.nodeType && draft.nodeType !== "agent" && (
              <NodeConfigEditor
                nodeType={draft.nodeType}
                config={draft.nodeConfig ?? {}}
                models={installed.models}
                presets={presets}
                onChange={(cfg) => set("nodeConfig", cfg)}
              />
            )}
            <CardModelField
              model={draft.model}
              backend={draft.backend}
              models={installed.models}
              modelsState={installed.modelsState}
              onChange={patch}
            />
            <PromptFields draft={draft} set={set} />
            <ColorField
              color={draft.color}
              onChange={(color) => set("color", color)}
            />
            <SchedulePicker
              schedule={draft.schedule ?? null}
              error={schedErr}
              warning={schedWarn}
              onChange={setSchedule}
            />
            {draft.schedule && draft.unattended === true && (
              <p className="wf-field-hint wf-sched-warn">
                Scheduled with auto-approve: when it fires, this card runs its
                tools without you, shell commands and MCP tools included.
              </p>
            )}
            <AutoApproveField
              checked={draft.unattended === true}
              onChange={setUnattended}
            />
            {draft.needsReview !== true && (
              <CardApprovals
                card={draft}
                presets={presets}
                upstream={upstream}
                workspace={workspace}
                onChange={patch}
              />
            )}
            <ModelParamsFields
              params={draft.params}
              onChange={(params) => set("params", params)}
            />
            <RetryFields
              retry={draft.retry}
              onChange={(retry) => set("retry", retry)}
            />
            <AdvancedFields
              nodeType={draft.nodeType}
              config={draft.nodeConfig}
              patch={patchConfig}
            />
            <ToolPicker
              selected={draft.tools}
              onChange={setTools}
              onToggleOne={toggleTool}
            />
            {onTest && <TestCardSection draft={draft} onTest={onTest} />}
          </div>
          <div className="wf-form-foot">
            <button type="button" className="wf-btn" onClick={handleCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="wf-btn wf-btn-primary"
              onClick={handleSave}
              disabled={saveErr != null}
              title={saveErr ?? "Save card"}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
