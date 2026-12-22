import { useState } from "react";
import type { WorkflowCard } from "../../types";
import { workspaceLabel } from "../../lib/workflow/review";
import type { RunQuestions } from "../../lib/workflow/pre-run";
import { ConfirmDialog } from "../ConfirmDialog";

export interface PreRunCheck extends RunQuestions {
  /** Record the answers and start. `anySite` is the user's choice for `web`;
   *  the dialog cannot be approved until the `direct` cards are allowed. */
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
  const [allowDirect, setAllowDirect] = useState(false);
  const mustAllow = check.direct.length > 0 && !allowDirect;
  const local = check.web.filter((w) => w.local).map((w) => w.card);
  const webOnly = check.web.filter((w) => !w.local).map((w) => w.card);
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
            disabled={mustAllow}
            title={mustAllow ? "Tick the box first, or cancel." : undefined}
            onClick={() => {
              if (!mustAllow) onApprove(anySite);
            }}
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
        {check.direct.length > 0 && (
          <div>
            {names(check.direct)} {check.direct.length === 1 ? "runs" : "run"}{" "}
            shell commands or MCP tools without asking. Those can read data from
            this Mac and send it to any site; no site limit applies to them.
            <label
              style={{ display: "flex", gap: 8, marginTop: 6 }}
              className="wf-field-check"
            >
              <input
                type="checkbox"
                data-testid="wf-prerun-direct"
                checked={allowDirect}
                onChange={(e) => setAllowDirect(e.target.checked)}
              />
              <span>
                Let {check.direct.length === 1 ? "it" : "them"} send requests
                to any site. Without this the run cannot start; cancel and turn
                off auto-approve to run without it.
              </span>
            </label>
          </div>
        )}
        {check.web.length > 0 && (
          <div>
            {local.length > 0 && (
              <div>
                {names(local)} can see data from this Mac and can also reach the
                web, so that data could be sent out.
              </div>
            )}
            {webOnly.length > 0 && (
              <div>{names(webOnly)} can reach the web.</div>
            )}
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
                Let them send requests to any site. Unticked: once a card has
                read local data, a web page or another card&apos;s text, it only
                contacts the sites listed in that card&apos;s editor, taken from
                its instructions; check each card&apos;s list first.
              </span>
            </label>
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
