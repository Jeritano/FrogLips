import { useEffect, useState } from "react";
import {
  setOllamaCloudAsker,
  type OllamaCloudQuestion,
} from "../lib/inference-gate";
import { ConfirmDialog } from "./ConfirmDialog";

/** How long the send button stays inactive after the question appears. */
export const CLOUD_ROUTE_ARM_MS = 700;

interface Open {
  question: OllamaCloudQuestion;
  answer: (ok: boolean) => void;
}

/**
 * Asks, once per session and proxy setting, before an Ollama Cloud chat goes
 * out through an Ollama service that does not use the proxy. Mount once per
 * window that chats; without it such chats are refused.
 */
export function OllamaCloudRouteHost() {
  const [open, setOpen] = useState<Open | null>(null);

  useEffect(
    () =>
      setOllamaCloudAsker(
        (question, signal) =>
          new Promise<boolean>((resolve) => {
            let settled = false;
            const answer = (ok: boolean) => {
              if (settled) return;
              settled = true;
              signal.removeEventListener("abort", withdraw);
              setOpen((cur) => (cur?.answer === answer ? null : cur));
              resolve(ok);
            };
            const withdraw = () => answer(false);
            if (signal.aborted) return resolve(false);
            signal.addEventListener("abort", withdraw, { once: true });
            setOpen({ question, answer });
          }),
      ),
    [],
  );

  if (!open) return null;
  return <CloudRouteDialog key={open.question.model} open={open} />;
}

function CloudRouteDialog({ open }: { open: Open }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), CLOUD_ROUTE_ARM_MS);
    return () => clearTimeout(t);
  }, []);
  const { question, answer } = open;
  return (
    <ConfirmDialog
      ariaLabel="Ollama Cloud without the proxy"
      data-testid="ollama-cloud-route-confirm"
      onDismiss={() => answer(false)}
      outsideClickDismisses={false}
      title={`Send to ${question.model} without the proxy?`}
      actions={
        <>
          <button className="agent-confirm-deny" onClick={() => answer(false)}>
            Don't send
          </button>
          <button
            className="agent-confirm-allow"
            data-testid="ollama-cloud-route-allow"
            disabled={!armed}
            onClick={() => answer(true)}
          >
            Send for this session
          </button>
        </>
      }
    >
      <div className="cs-confirm-body">
        {question.model} runs on Ollama Cloud (ollama.com). The request is made
        by the Ollama service, not by Froglips: {question.reason}
      </div>
      <div className="cs-confirm-body">
        If you send, Ollama Cloud chats go out this way until Froglips quits or
        the proxy setting changes, including those from runs nobody is
        watching, such as Flows and chat connectors. Until you agree, those are
        refused.
      </div>
    </ConfirmDialog>
  );
}
