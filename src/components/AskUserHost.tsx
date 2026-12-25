import { useEffect, useState, useSyncExternalStore } from "react";
import {
  ANSWER_MAX_BYTES,
  answerLooksSensitive,
  answerQuestion,
  declineQuestion,
  pendingQuestions,
  subscribeQuestions,
  type PendingQuestion,
} from "../lib/agent-loop/ask-user";
import { countHidden, describeOrigin } from "../lib/agent-loop/approval-view";
import { requestAttentionIfAway } from "../lib/attention";
import { logDiag } from "../lib/diagnostics";
import { ConfirmDialog } from "./ConfirmDialog";
import { Revealed } from "./ToolApprovalDialog";

/** How long Send stays inactive after a question appears. */
export const QUESTION_ARM_MS = 700;

/**
 * Shows the questions runs in this window ask, one at a time, oldest first.
 * Mount once per window.
 */
export function AskUserHost() {
  const queue = useSyncExternalStore(subscribeQuestions, pendingQuestions);
  const [failure, setFailure] = useState<string | null>(null);
  const current = queue[0];
  if (failure) {
    return (
      <ConfirmDialog
        ariaLabel="Answer not delivered"
        data-testid="ask-user-failed"
        onDismiss={() => setFailure(null)}
        title="Answer not delivered"
        actions={
          <button className="agent-confirm-allow" onClick={() => setFailure(null)}>
            OK
          </button>
        }
      >
        <div className="ask-user-hint">{failure}</div>
      </ConfirmDialog>
    );
  }
  if (!current) return null;
  return (
    <AskUserDialog
      key={current.id}
      question={current}
      waiting={queue.length - 1}
      onFailed={setFailure}
    />
  );
}

function AskUserDialog({
  question,
  waiting,
  onFailed,
}: {
  question: PendingQuestion;
  waiting: number;
  onFailed: (message: string) => void;
}) {
  const [answer, setAnswer] = useState("");
  const [armed, setArmed] = useState(false);
  const [checkSecret, setCheckSecret] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setArmed(true), QUESTION_ARM_MS);
    return () => clearTimeout(t);
  }, []);

  useEffect(requestAttentionIfAway, []);

  const tooLong = new TextEncoder().encode(answer).length > ANSWER_MAX_BYTES;
  const canSend = armed && !sending && !!answer.trim() && !tooLong;
  const hidden = countHidden(question.question) + countHidden(question.hint ?? "");

  const send = async (confirmed = false) => {
    if (!canSend) return;
    if (!confirmed && answerLooksSensitive(answer)) {
      setCheckSecret(true);
      return;
    }
    setSending(true);
    try {
      await answerQuestion(question.id, answer.trim());
    } catch (e) {
      onFailed(
        `This question is no longer waiting for an answer (the run that asked it has ended). Nothing was sent. ${String(e)}`,
      );
    }
  };

  const decline = () => {
    void declineQuestion(question.id).catch((err) =>
      logDiag({
        level: "info",
        source: "ask-user",
        message: "declining a question that had already ended",
        detail: err,
      }),
    );
  };

  return (
    <ConfirmDialog
      ariaLabel="Question from the AI model"
      data-testid="ask-user-modal"
      boxClassName="ask-user-box agent-confirm-wide"
      onDismiss={decline}
      outsideClickDismisses={false}
      autoFocus={false}
      title={
        <>
          Question from the AI model
          <div className="agent-confirm-origin" data-testid="ask-user-origin">
            Asked by {describeOrigin(question.origin)}
            {waiting > 0 && ` · ${waiting} more waiting`}
          </div>
          <div className="ask-user-warning" role="note">
            The model wrote this question. It may be repeating text from a web
            page or file. Do not enter passwords, API keys or codes.
          </div>
        </>
      }
      actions={
        checkSecret ? (
          <>
            <button
              className="agent-confirm-deny"
              onClick={() => setCheckSecret(false)}
            >
              Edit answer
            </button>
            <button
              className="agent-confirm-allow"
              data-testid="ask-user-send-anyway"
              onClick={() => void send(true)}
              disabled={!canSend}
            >
              Send anyway
            </button>
          </>
        ) : (
          <>
            <button
              className="agent-confirm-deny"
              data-testid="ask-user-decline"
              onClick={decline}
            >
              Don't answer
            </button>
            <button
              className="agent-confirm-allow"
              data-testid="ask-user-send"
              onClick={() => void send()}
              disabled={!canSend}
            >
              Send
            </button>
          </>
        )
      }
    >
      {hidden > 0 && (
        <div className="agent-risk-warning">
          The question contains {hidden} hidden or text-direction character
          {hidden === 1 ? "" : "s"}, shown as ⟦…⟧.
        </div>
      )}
      <div className="ask-user-question" data-testid="ask-user-question">
        <Revealed text={question.question} />
      </div>
      {question.hint && (
        <div className="ask-user-hint">
          <Revealed text={question.hint} />
        </div>
      )}
      <textarea
        className="ask-user-input"
        data-testid="ask-user-input"
        value={answer}
        onChange={(e) => {
          setAnswer(e.target.value);
          setCheckSecret(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send(checkSecret);
          }
        }}
        placeholder="Your answer (Cmd+Enter to send, Esc to skip)…"
        autoFocus
        rows={3}
      />
      {tooLong && (
        <div className="agent-risk-warning">
          The answer is too long ({ANSWER_MAX_BYTES / 1024} KB at most).
        </div>
      )}
      {checkSecret && (
        <div className="agent-risk-warning ask-user-secret" data-testid="ask-user-secret">
          This looks like a password, key or code. The model, its provider and any
          site it contacts would see it. Send it only if you are sure the question
          came from your own task.
        </div>
      )}
    </ConfirmDialog>
  );
}
