import { FlowsTopbar } from "./FlowsTopbar";

interface Props {
  name: string;
  onNameChange: (name: string) => void;
  /** What is wrong with the chain of cards, or null. */
  warning: string | null;
  /** A run is going, of this flow or another. */
  running: boolean;
  canRun: boolean;
  onBack: () => void;
  onExport: () => void;
  onOpenHistory: () => void;
  onOpenSkills: () => void;
  onRun: () => void;
  onStop: () => void;
}

/** The top bar while a flow is open. */
export function FlowEditorHeader({
  name,
  onNameChange,
  warning,
  running,
  canRun,
  onBack,
  onExport,
  onOpenHistory,
  onOpenSkills,
  onRun,
  onStop,
}: Props) {
  return (
    <FlowsTopbar>
      <button type="button" className="wf-btn" onClick={onBack}>
        ← Workflows
      </button>
      <input
        className="wf-name-input"
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
        aria-label="Workflow name"
      />
      {warning && (
        <span className="wf-warning" role="status" data-testid="wf-warning">
          ⚠ {warning}
        </span>
      )}
      {running && (
        <span
          className="wf-warning"
          role="status"
          data-testid="wf-run-warning"
          style={{ color: "var(--accent, #6c8eff)" }}
        >
          ● Run in progress — safe to navigate away.
        </span>
      )}
      {/* `margin-left: auto` puts this button and all after it at the right
          end of the bar. `.topbar-action` keeps them compact, so the row is as
          high as the chat ModelPicker's. */}
      <button
        type="button"
        className="wf-btn topbar-action"
        style={{ marginLeft: "auto" }}
        onClick={onExport}
        data-testid="wf-export-btn"
        title="Copy this Flow to the clipboard — paste to share or back it up"
      >
        Export
      </button>
      <button
        type="button"
        className="wf-btn topbar-action"
        onClick={onOpenHistory}
        data-testid="wf-open-history"
        title="View past runs of this workflow"
      >
        History
      </button>
      <button
        type="button"
        className="wf-btn topbar-action"
        onClick={onOpenSkills}
        data-testid="wf-open-skills"
        title="View procedural-memory skills saved by agent runs"
      >
        Skills
      </button>
      {running ? (
        <button
          type="button"
          className="wf-btn wf-btn-danger topbar-action"
          onClick={onStop}
        >
          Stop
        </button>
      ) : (
        <button
          type="button"
          className="wf-btn wf-btn-primary topbar-action"
          onClick={onRun}
          disabled={!canRun}
          title={
            canRun ? "Run workflow" : "Add cards and a valid linear chain first"
          }
        >
          Run workflow
        </button>
      )}
    </FlowsTopbar>
  );
}
