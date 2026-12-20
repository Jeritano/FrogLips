import { useAskUserModal } from "../hooks/useAskUserModal";
import { ConfirmDialog } from "./ConfirmDialog";

/**
 * Shows the agent's `ask_user` questions. Mounted once per window, outside the
 * switchable views, so a question from a Flow or a background agent is seen
 * whichever view is open.
 */
export function AskUserHost({ onError }: { onError: (msg: string) => void }) {
  const askUser = useAskUserModal(onError);
  if (!askUser.askUserReq) return null;
  return (
    <ConfirmDialog
      ariaLabel="Agent question"
      onDismiss={askUser.cancelAskUser}
      title="Agent asks:"
      actions={
        <>
          <button
            className="agent-confirm-deny"
            onClick={askUser.cancelAskUser}
          >
            Cancel
          </button>
          <button
            className="agent-confirm-allow"
            onClick={askUser.submitAskUser}
            disabled={!askUser.askUserAnswer.trim()}
          >
            Send
          </button>
        </>
      }
    >
      <div style={{ padding: "8px 0", fontSize: 13 }}>
        {askUser.askUserReq.question}
      </div>
      {askUser.askUserReq.hint && (
        <div
          style={{
            padding: "0 0 8px 0",
            fontSize: 11,
            color: "var(--text-muted)",
          }}
        >
          {askUser.askUserReq.hint}
        </div>
      )}
      <textarea
        className="ask-user-input"
        value={askUser.askUserAnswer}
        onChange={(e) => askUser.setAskUserAnswer(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            askUser.submitAskUser();
          } else if (e.key === "Escape") {
            e.preventDefault();
            askUser.cancelAskUser();
          }
        }}
        placeholder="Your answer (Cmd+Enter to send, Esc to cancel)…"
        autoFocus
        rows={3}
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
