import { ConfirmDialog } from "../ConfirmDialog";
import { VisibleText } from "../VisibleText";

interface Props {
  cardName: string;
  question: string;
  /** What the card wrote, shown as plain text with hidden characters marked
   *  so the user can check the scope. */
  report: string;
  onAnswer: (yes: boolean) => void;
}

/**
 * The yes/no question a Flow must have answered before its next card starts.
 * Closing the dialog counts as No.
 */
export function ContinueDialog({
  cardName,
  question,
  report,
  onAnswer,
}: Props) {
  return (
    <ConfirmDialog
      ariaLabel="Flow question"
      title={`Flow paused after "${cardName}"`}
      data-testid="flow-continue-dialog"
      onDismiss={() => onAnswer(false)}
      actions={
        <>
          <button
            className="agent-confirm-deny"
            data-testid="flow-continue-no"
            onClick={() => onAnswer(false)}
          >
            No, stop the flow
          </button>
          <button
            className="agent-confirm-allow"
            data-testid="flow-continue-yes"
            onClick={() => onAnswer(true)}
          >
            Yes, continue
          </button>
        </>
      }
    >
      <div style={{ padding: "8px 0", fontSize: 13 }}>{question}</div>
      {report.trim() && (
        <>
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            What this card reported:
          </div>
          <pre
            style={{
              maxHeight: 220,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              fontSize: 12,
              margin: "4px 0 8px",
            }}
          >
            <VisibleText text={report.trim()} />
          </pre>
        </>
      )}
    </ConfirmDialog>
  );
}
