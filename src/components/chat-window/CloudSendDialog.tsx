import { useCallback, useRef, useState } from "react";
import type { CloudSendRequest } from "../../hooks/useChatSend";
import { useEvent } from "../../hooks/useEvent";
import { isCloudModel } from "../../lib/model-locality";
import type { ServerStatus } from "../../types";
import { ConfirmDialog } from "../ConfirmDialog";

/** Asks the user before a message goes to a cloud model. */
export function useCloudSendQuestion() {
  const [question, setQuestion] = useState<CloudSendRequest | null>(null);
  const resolveRef = useRef<((ok: boolean) => void) | null>(null);
  const ask = useEvent(
    (req: CloudSendRequest): Promise<boolean> =>
      new Promise((resolve) => {
        // A newer question replaces an unanswered one, which counts as "no".
        resolveRef.current?.(false);
        resolveRef.current = resolve;
        setQuestion(req);
      }),
  );
  const answer = useCallback((ok: boolean) => {
    resolveRef.current?.(ok);
    resolveRef.current = null;
    setQuestion(null);
  }, []);
  return { question, ask, answer };
}

export function CloudSendDialog({
  question,
  status,
  onAnswer,
}: {
  question: CloudSendRequest;
  status: ServerStatus | null;
  onAnswer: (ok: boolean) => void;
}) {
  return (
    <ConfirmDialog
      ariaLabel="Confirm a send that may leave this Mac"
      data-testid="cloud-send-confirm"
      onDismiss={() => onAnswer(false)}
      title={
        question.reason === "route"
          ? `Send this conversation to ${question.provider}?`
          : `Local route unavailable: send to ${question.provider} instead?`
      }
      actions={
        <>
          <button
            className="agent-confirm-deny"
            onClick={() => onAnswer(false)}
          >
            {question.reason === "route" ? "Keep it on this Mac" : "Don't send"}
          </button>
          <button
            className="agent-confirm-allow"
            data-testid="cloud-send-confirm-allow"
            onClick={() => onAnswer(true)}
          >
            Send to {question.model}
          </button>
        </>
      }
    >
      <div className="cs-confirm-body">
        {question.reason === "route"
          ? `Auto-route picked "${question.routeLabel}" (${question.model}), which ${question.place}. ${
              isCloudModel(status?.backend, status?.model)
                ? "Froglips could not confirm that the model used so far runs on this Mac."
                : "So far this conversation has stayed on this Mac."
            }`
          : `This message matched the local route "${question.routeLabel}", but its model isn't loaded. The active model, ${question.model}, ${question.place}.`}{" "}
        It would receive: {question.includes.join(", ")}.
      </div>
    </ConfirmDialog>
  );
}
