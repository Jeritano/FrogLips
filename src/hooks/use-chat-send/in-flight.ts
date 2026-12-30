import { useCallback, useRef } from "react";
import type { Message } from "../../types";
import { loadAgentLoop } from "./shared";

/**
 * The send being answered: at most one at a time, whichever chat it belongs
 * to. It goes on while the user looks at another chat.
 */
export function useInFlightSend() {
  const abortRef = useRef<AbortController | null>(null);
  /** The chat the send in flight belongs to, and its plain reply so far. */
  const convIdRef = useRef<number | null>(null);
  const liveReplyRef = useRef<string | undefined>(undefined);
  /** The plain reply being written or saved; ends with the message it added. */
  const plainRef = useRef<Promise<Message | undefined> | null>(null);

  const inFlight = () =>
    abortRef.current !== null && !abortRef.current.signal.aborted;

  /** Stop the send in flight, if any, and put a new one in its place. */
  const begin = (convId: number, liveReply: string | undefined) => {
    // The older stream would go on appending tokens otherwise. Its shell is
    // keyed by its own signal, so no other loop's shell is stopped.
    const prevSignal = abortRef.current?.signal;
    abortRef.current?.abort();
    if (prevSignal)
      void loadAgentLoop().then((m) => m.cancelActiveShell(prevSignal));
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    convIdRef.current = convId;
    liveReplyRef.current = liveReply;
    const isLatest = () => abortRef.current === ctrl;
    return {
      ctrl,
      isLatest,
      setLiveReply: (text: string) => {
        liveReplyRef.current = text;
      },
      finish: () => {
        // A send that replaced this one keeps its own controller, or its Stop
        // would do nothing.
        if (!isLatest()) return false;
        abortRef.current = null;
        return true;
      },
    };
  };

  const plainReplyRuns = async (reply: Promise<Message | undefined>) => {
    plainRef.current = reply;
    try {
      return await reply;
    } finally {
      if (plainRef.current === reply) plainRef.current = null;
    }
  };

  /** Stop the plain reply still being written in `convId`, if any, and wait
   *  until it is saved, so that it comes before what is said next. */
  const endPlainReply = async (convId: number) => {
    if (!plainRef.current || convIdRef.current !== convId) return undefined;
    abortRef.current?.abort();
    return plainRef.current.catch(() => undefined);
  };

  /** Another chat than `convId` is being answered. */
  const busyElsewhere = (convId: number | null) =>
    inFlight() && convIdRef.current !== convId;

  const liveReply = useCallback(
    (convId: number | undefined) =>
      inFlight() && convIdRef.current === convId
        ? liveReplyRef.current
        : undefined,
    [],
  );

  const abort = useCallback(() => {
    // Keyed by this loop's own signal, so only its shell is stopped.
    const sig = abortRef.current?.signal ?? null;
    void loadAgentLoop().then((m) => m.cancelActiveShell(sig));
    abortRef.current?.abort();
  }, []);

  return {
    begin,
    endPlainReply,
    plainReplyRuns,
    busyElsewhere,
    liveReply,
    abort,
  };
}
