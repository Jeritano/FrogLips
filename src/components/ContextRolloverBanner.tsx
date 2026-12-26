import { useEffect, useMemo, useRef, useState } from "react";
import {
  AUTO_CONTINUE_THRESHOLD,
  ROLLOVER_BACKENDS,
  rolloverIsRemote,
  runContinuation,
  shouldAutoContinue,
} from "../lib/auto-continue";
import { prefetchContextLength } from "../lib/model-context-lookup";
import { cloudProviderLabel } from "../lib/model-locality";
import { logDiag } from "../lib/diagnostics";
import { announce } from "../lib/announce";
import type { Conversation, Message, ServerStatus } from "../types";

interface Props {
  messages: Message[];
  status: ServerStatus | null;
  conversation: Conversation | null;
  /** Called with the new conversation id after a successful rollover. */
  onContinued: (newConvId: number) => void;
  /** True while a reply streams or an agent run is active. */
  isWorking?: boolean;
}

/** Seconds to wait before auto-firing the rollover after the banner appears. */
const AUTO_FIRE_DELAY_S = 5;

/** True when the list is loaded for `convId` (not a previous chat's rows). */
function messagesBelongTo(messages: Message[], convId: number): boolean {
  if (messages.length === 0) return false;
  return (
    messages[0].conversation_id === convId &&
    messages[messages.length - 1].conversation_id === convId
  );
}

/**
 * Banner above the composer when the active conversation is past the
 * auto-continue threshold (~85% of the model's context window).
 *
 *  - Auto-fires after a short countdown only for a local model, once per
 *    conversation, after the real context size is known and the conversation
 *    has grown since its messages finished loading. A cloud model always
 *    needs an explicit click that names the provider.
 *  - Never shows or fires while a reply or agent run is in progress.
 *  - A failure stops the countdown and offers "Try again"; the summary call
 *    can be cancelled while it runs.
 */
export function ContextRolloverBanner({
  messages,
  status,
  conversation,
  onContinued,
  isWorking = false,
}: Props) {
  const model = status?.model ?? null;
  // Re-run the check once the authoritative context size arrives.
  const [sizeKnown, setSizeKnown] = useState<string | null>(null);
  const sizeKey = `${status?.backend ?? ""}:${model ?? ""}`;
  const due = useMemo(
    () => shouldAutoContinue(messages, model, status),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, status, sizeKnown],
  );
  useEffect(() => {
    if (!due || !model || !status) return;
    let alive = true;
    void prefetchContextLength(model, status).then((n) => {
      if (alive && n != null) setSizeKnown(sizeKey);
    });
    return () => {
      alive = false;
    };
  }, [due, model, status, sizeKey]);

  const [rolling, setRolling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [readyId, setReadyId] = useState<number | null>(null);
  const [countdown, setCountdown] = useState(AUTO_FIRE_DELAY_S);
  const [dismissedId, setDismissedId] = useState<number | null>(null);
  // Conversations that already had their one automatic attempt.
  const autoFiredRef = useRef<Set<number>>(new Set());
  // Message count from the first message list that belongs to this
  // conversation and model: opening a chat (while its messages load) or
  // switching models never auto-fires; only growth after that does.
  const baselineRef = useRef<{ convId: number; key: string; count: number } | null>(
    null,
  );
  const workingRef = useRef(isWorking);
  workingRef.current = isWorking;

  useEffect(() => {
    setDismissedId(null);
    setErr(null);
    setRolling(false);
    setReadyId(null);
  }, [conversation?.id, sizeKey]);

  const convId = conversation?.id ?? null;
  useEffect(() => {
    const b = baselineRef.current;
    if (convId == null) {
      baselineRef.current = null;
      return;
    }
    if (b && b.convId === convId && b.key === sizeKey) return;
    baselineRef.current = messagesBelongTo(messages, convId)
      ? { convId, key: sizeKey, count: messages.length }
      : null;
  }, [convId, sizeKey, messages]);
  const baseline = baselineRef.current;
  const grewWhileOpen =
    baseline != null &&
    baseline.convId === convId &&
    baseline.key === sizeKey &&
    messages.length > baseline.count;

  const supported =
    !!status?.running && !!model && ROLLOVER_BACKENDS.has(status.backend ?? "");
  const remote = rolloverIsRemote(status);
  const provider = cloudProviderLabel(status?.backend, model);

  const visible =
    due &&
    supported &&
    !rolling &&
    !isWorking &&
    conversation != null &&
    dismissedId !== conversation.id;

  const autoAllowed =
    visible &&
    !remote &&
    !err &&
    sizeKnown === sizeKey &&
    conversation != null &&
    !autoFiredRef.current.has(conversation.id) &&
    grewWhileOpen;

  useEffect(() => {
    setCountdown(AUTO_FIRE_DELAY_S);
    if (!autoAllowed) return;
    const id = setInterval(() => {
      setCountdown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [autoAllowed]);

  const abortRef = useRef<AbortController | null>(null);
  // A summary belongs to the chat and model it was started for: leaving either
  // cancels it.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [conversation?.id, sizeKey],
  );
  useEffect(() => {
    if (!autoAllowed || countdown !== 0 || !conversation) return;
    autoFiredRef.current.add(conversation.id);
    fire();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countdown, autoAllowed]);

  function fire() {
    if (!status || !conversation || rolling || workingRef.current) return;
    if (!ROLLOVER_BACKENDS.has(status.backend ?? "")) return;
    const conv = conversation;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRolling(true);
    setErr(null);
    announce("Summarizing this conversation and continuing in a new chat…");
    runContinuation(conv, messages, status, ctrl.signal)
      .then((newId) => {
        if (ctrl.signal.aborted) return;
        if (workingRef.current) {
          // Something started meanwhile: don't move the user away from it.
          setReadyId(newId);
          return;
        }
        announce(
          "Continued in a new chat. Older history is kept in the previous thread.",
        );
        onContinued(newId);
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        logDiag({
          level: "warn",
          source: "auto-continue",
          message: "rollover failed",
          detail: e,
        });
        setDismissedId(conv.id);
        setErr(`Could not summarize and continue: ${e}`);
      })
      .finally(() => {
        // A cancelled run leaves the state of any newer one alone.
        if (abortRef.current !== ctrl) return;
        abortRef.current = null;
        setRolling(false);
      });
  }

  function dismiss() {
    abortRef.current?.abort();
    abortRef.current = null;
    setRolling(false);
    if (conversation) setDismissedId(conversation.id);
    setErr(null);
    setReadyId(null);
  }

  if (readyId != null) {
    return (
      <div className="ctx-rollover" role="status" aria-live="polite">
        <span className="ctx-rollover-msg">
          A continued chat with the summary is ready.
        </span>
        <div className="ctx-rollover-actions">
          <button
            type="button"
            className="ctx-rollover-btn ctx-rollover-btn-primary"
            onClick={() => {
              const id = readyId;
              setReadyId(null);
              onContinued(id);
            }}
          >
            Open it
          </button>
          <button type="button" className="ctx-rollover-btn" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  if (!visible && !rolling && !err) return null;

  return (
    <div
      className="ctx-rollover"
      role="status"
      aria-live="polite"
      data-testid="ctx-rollover"
    >
      {rolling ? (
        <>
          <span className="ctx-rollover-msg">
            Summarizing & continuing in a new chat…
          </span>
          <button
            type="button"
            className="ctx-rollover-btn"
            onClick={dismiss}
            data-testid="ctx-rollover-cancel"
          >
            Cancel
          </button>
        </>
      ) : err ? (
        <>
          <span className="ctx-rollover-msg">⚠ {err}</span>
          <div className="ctx-rollover-actions">
            {supported && !isWorking && (
              <button
                type="button"
                className="ctx-rollover-btn ctx-rollover-btn-primary"
                onClick={fire}
                data-testid="ctx-rollover-retry"
              >
                Try again
              </button>
            )}
            <button type="button" className="ctx-rollover-btn" onClick={dismiss}>
              Dismiss
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="ctx-rollover-msg" data-testid="ctx-rollover-msg">
            Conversation is {Math.round(AUTO_CONTINUE_THRESHOLD * 100)}%+ full
            {remote
              ? ` — summarizing sends it to ${provider}.`
              : autoAllowed
                ? ` — auto-continuing in ${countdown}s.`
                : "."}
          </span>
          <div className="ctx-rollover-actions">
            <button
              type="button"
              className="ctx-rollover-btn ctx-rollover-btn-primary"
              onClick={fire}
              data-testid="ctx-rollover-continue"
            >
              {remote ? `Summarize with ${provider}` : "Continue now"}
            </button>
            <button type="button" className="ctx-rollover-btn" onClick={dismiss}>
              Not yet
            </button>
          </div>
        </>
      )}
    </div>
  );
}
