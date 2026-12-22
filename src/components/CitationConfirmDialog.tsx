import { ConfirmDialog } from "./ConfirmDialog";
import { VisibleText } from "./VisibleText";
import type { CitationConfirm } from "../hooks/useCitationOpener";

/** Asks before a file a model's citation names opens in an editor. Shows the
 *  real file (links followed), with hidden characters in its path marked. */
export function CitationConfirmDialog({
  confirm,
  onCancel,
  onOpen,
}: {
  confirm: CitationConfirm;
  onCancel: () => void;
  onOpen: () => void;
}) {
  return (
    <ConfirmDialog
      ariaLabel="Open file in editor"
      data-testid="citation-confirm-modal"
      onDismiss={onCancel}
      title="Open file in editor?"
      actions={
        <>
          <button className="agent-confirm-deny" onClick={onCancel}>
            Cancel
          </button>
          <button
            data-testid="citation-confirm-allow"
            className="agent-confirm-allow"
            onClick={onOpen}
          >
            Open
          </button>
        </>
      }
    >
      <div
        style={{
          padding: "8px 0",
          fontSize: 12,
          color: "var(--text-muted)",
        }}
      >
        This citation was written by the model. This file will open in an
        external editor:
      </div>
      <pre className="agent-confirm-args" data-testid="citation-confirm-path">
        <VisibleText text={confirm.resolved} />
        {confirm.line ? `:${confirm.line}` : ""}
      </pre>
      {confirm.linkedFrom && (
        <div
          data-testid="citation-confirm-link"
          style={{ fontSize: 12, color: "var(--text-muted)" }}
        >
          The citation named <VisibleText text={confirm.linkedFrom} />, which is
          a link to this file.
        </div>
      )}
    </ConfirmDialog>
  );
}
