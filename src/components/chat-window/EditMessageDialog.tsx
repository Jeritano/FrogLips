import { chatComposerProps } from "../../lib/agent-loop/pasted-text";
import { ConfirmDialog } from "../ConfirmDialog";

/** Edits an earlier message; sending it again replaces what came after it. */
export function EditMessageDialog({
  text,
  onChange,
  onCancel,
  onSubmit,
}: {
  text: string;
  onChange: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <ConfirmDialog
      ariaLabel="Edit message"
      data-testid="edit-message-modal"
      onDismiss={onCancel}
      title="Edit message"
      actions={
        <>
          <button className="agent-confirm-deny" onClick={onCancel}>
            Cancel
          </button>
          <button
            data-testid="edit-message-submit"
            className="agent-confirm-allow"
            onClick={onSubmit}
            disabled={!text.trim()}
          >
            Resend
          </button>
        </>
      }
    >
      <textarea
        className="ask-user-input"
        {...chatComposerProps}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        placeholder="Edit your message (Cmd+Enter to resend, Esc to cancel)…"
        autoFocus
        rows={4}
        style={{
          width: "100%",
          boxSizing: "border-box",
          background: "var(--surface)",
          color: "var(--text)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          padding: 8,
          fontSize: 13,
          fontFamily: "inherit",
          resize: "vertical",
        }}
      />
    </ConfirmDialog>
  );
}
