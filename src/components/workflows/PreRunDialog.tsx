import { useState } from "react";
import type { WorkflowCard } from "../../types";
import { workspaceLabel } from "../../lib/workflow/review";
import { ConfirmDialog } from "../ConfirmDialog";

export interface PreRunCheck {
  /** Cards that act without asking and are not approved for this folder. */
  folder: WorkflowCard[];
  /** Cards that see local data and reach the web, not decided yet. */
  web: WorkflowCard[];
  root: string | null;
  /** Record the answers and start. `anySite` is the user's choice for `web`. */
  approve: (anySite: boolean) => void;
}

const names = (cards: WorkflowCard[]) =>
  cards.map((c) => `"${c.name}"`).join(", ");

/** Asks once for the approvals a run needs, before any model or card starts. */
export function PreRunDialog({
  check,
  onApprove,
  onCancel,
}: {
  check: PreRunCheck;
  onApprove: (anySite: boolean) => void;
  onCancel: () => void;
}) {
  const [anySite, setAnySite] = useState(false);
  const elsewhere = [
    ...new Set(
      check.folder.flatMap((c) =>
        c.armedWorkspace != null ? [workspaceLabel(c.armedWorkspace)] : [],
      ),
    ),
  ];
  return (
    <ConfirmDialog
      ariaLabel="Approve this run"
      title="Before this Flow runs"
      data-testid="wf-prerun"
      onDismiss={onCancel}
      actions={
        <>
          <button className="agent-confirm-deny" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="agent-confirm-allow"
            data-testid="wf-prerun-approve"
            onClick={() => onApprove(anySite)}
          >
            Approve and run
          </button>
        </>
      }
    >
      <div style={{ fontSize: 13, display: "grid", gap: 10, padding: "8px 0" }}>
        {check.folder.length > 0 && (
          <div>
            {names(check.folder)} will act without asking you, in{" "}
            <strong>{workspaceLabel(check.root)}</strong>.
            {elsewhere.length > 0 &&
              ` Until now this was approved for ${elsewhere.join(", ")}.`}
          </div>
        )}
        {check.web.length > 0 && (
          <div>
            {names(check.web)} can see data from this Mac and can also reach the
            web, so that data could be sent out.
            <label
              style={{ display: "flex", gap: 8, marginTop: 6 }}
              className="wf-field-check"
            >
              <input
                type="checkbox"
                data-testid="wf-prerun-any-site"
                checked={anySite}
                onChange={(e) => setAnySite(e.target.checked)}
              />
              <span>
                Let it send requests to any site. Unticked: only sites named in
                its instructions.
              </span>
            </label>
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
