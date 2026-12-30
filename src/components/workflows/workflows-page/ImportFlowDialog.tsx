import { useState } from "react";
import { isBackdropClick } from "../../../lib/backdrop";
import { flowFromDoc } from "../../../lib/workflow/export";
import type { Workflow } from "../../../types";
import { importNotice, saveNewFlow } from "./new-flow";

/** Paste an exported Flow: it is checked, saved and handed on, with what the
 *  user should know about it. */
export function ImportFlowDialog({
  onImported,
  onClose,
}: {
  onImported: (flow: Workflow, notice: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  async function doImport() {
    const parsed = flowFromDoc(text);
    if (!parsed.ok) {
      setErr(parsed.error);
      return;
    }
    try {
      const flow = await saveNewFlow(parsed.name, parsed.graph);
      onImported(flow, importNotice(parsed));
    } catch (e) {
      setErr(`Failed to import: ${e}`);
    }
  }

  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Import a Flow"
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div className="dashboard-modal wf-import-modal">
        <h2 className="wf-import-title">Import a Flow</h2>
        <p className="wf-import-sub">
          Paste a Flow you exported (or someone shared). It arrives switched
          off: no schedule, no auto-approve, and every card waits for your
          review.
        </p>
        <textarea
          className="wf-import-textarea"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setErr(null);
          }}
          placeholder='{ "froglips_flow": 1, "name": "...", "graph": { ... } }'
          rows={10}
          data-testid="wf-import-textarea"
          autoFocus
        />
        {err && (
          <div className="wf-error" data-testid="wf-import-err">
            {err}
          </div>
        )}
        <div className="wf-import-actions">
          <button type="button" className="wf-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="wf-btn wf-btn-primary"
            onClick={() => void doImport()}
            disabled={!text.trim()}
            data-testid="wf-import-confirm"
          >
            Import Flow
          </button>
        </div>
      </div>
    </div>
  );
}
