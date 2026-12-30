import { useState } from "react";
import { Puzzle, X } from "lucide-react";
import type { TwoClickConfirm } from "../../../lib/use-two-click-confirm";
import {
  FLOW_TEMPLATES,
  type FlowTemplate,
} from "../../../lib/workflow/templates";
import type { Workflow } from "../../../types";
import { CollapsibleSidebar } from "../../CollapsibleSidebar";
import { EmptyState } from "../../EmptyState";
import { FlowsTopbar } from "./FlowsTopbar";
import { ImportFlowDialog } from "./ImportFlowDialog";

interface Props {
  list: Workflow[];
  err: string | null;
  onDismissErr: () => void;
  /** Deleting cannot be undone, so the first click only arms the button. */
  deleteConfirm: TwoClickConfirm;
  onOpen: (flow: Workflow) => void;
  onDelete: (id: number) => void;
  onCreate: () => void;
  onUseTemplate: (template: FlowTemplate) => void;
  /** A pasted flow was saved; `notice` says what was left out of it. */
  onImported: (flow: Workflow, notice: string) => void;
}

/** The page while no flow is open: the saved flows and the templates. */
export function FlowPicker({
  list,
  err,
  onDismissErr,
  deleteConfirm,
  onOpen,
  onDelete,
  onCreate,
  onUseTemplate,
  onImported,
}: Props) {
  const [importOpen, setImportOpen] = useState(false);

  return (
    <div
      className="wf-page wf-picker wf-picker-split"
      data-testid="workflows-page"
    >
      <FlowsTopbar>
        <h1 className="topbar-view-title">Flows</h1>
        <button
          type="button"
          className="wf-btn topbar-action"
          onClick={() => setImportOpen(true)}
          style={{ marginLeft: "auto" }}
          data-testid="wf-import-btn"
        >
          Import
        </button>
        <button
          type="button"
          className="wf-btn wf-btn-primary topbar-action"
          onClick={onCreate}
        >
          + New Flow
        </button>
      </FlowsTopbar>

      {/* Middle column: the user's saved / ongoing Flows. */}
      <div className="wf-picker-main">
        {err && (
          <div className="wf-error" role="alert" onClick={onDismissErr}>
            {err}
          </div>
        )}
        <h2 className="wf-templates-title wf-your-flows">Your Flows</h2>
        {list.length === 0 ? (
          <EmptyState
            icon={<Puzzle size={24} />}
            heading="No Flows yet"
            sub="Pick one from the Templates panel on the right, or use + New Flow to chain agents into a pipeline."
          />
        ) : (
          <ul className="wf-list">
            {list.map((w) => {
              const armed = deleteConfirm.armed === String(w.id);
              return (
                <li key={w.id} className="wf-list-item">
                  <button
                    type="button"
                    className="wf-list-open"
                    onClick={() => onOpen(w)}
                  >
                    <span className="wf-list-name">{w.name}</span>
                    <span className="wf-list-meta">
                      {w.graph.cards.length}{" "}
                      {w.graph.cards.length === 1 ? "card" : "cards"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="wf-list-del"
                    data-armed={armed || undefined}
                    onClick={() =>
                      deleteConfirm.request(String(w.id), () => onDelete(w.id))
                    }
                    aria-label={
                      armed ? `Delete ${w.name} for good` : `Delete ${w.name}`
                    }
                  >
                    {armed ? "Delete?" : <X size={16} />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Right rail: templates — scrollable, resizable, collapsible. */}
      <CollapsibleSidebar
        side="right"
        storageKey="flows.templates"
        title="Templates"
        collapsedLabel="Templates"
      >
        <p className="wf-templates-sub">
          Ready-made Flows that chain several agents on the model you have
          loaded (some send their hardest steps to an Ollama Cloud model, as
          their notes say). Click one to drop it on the canvas and customize.
        </p>
        <div className="wf-template-grid" data-testid="wf-templates">
          {FLOW_TEMPLATES.map((t) => (
            <button
              key={t.id}
              type="button"
              className="wf-template-card"
              data-testid={`wf-template-${t.id}`}
              onClick={() => onUseTemplate(t)}
            >
              <span className="wf-template-cat">{t.category}</span>
              <span className="wf-template-name">{t.name}</span>
              <span className="wf-template-summary">{t.summary}</span>
              <span className="wf-template-meta">
                {t.graph.cards.length} steps →
              </span>
            </button>
          ))}
        </div>
      </CollapsibleSidebar>

      {importOpen && (
        <ImportFlowDialog
          onImported={(flow, notice) => {
            setImportOpen(false);
            onImported(flow, notice);
          }}
          onClose={() => setImportOpen(false)}
        />
      )}
    </div>
  );
}
