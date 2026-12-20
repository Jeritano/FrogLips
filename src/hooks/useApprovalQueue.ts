import { useCallback, useEffect, useRef, useState } from "react";
import type { ConfirmContext, ConfirmDecision } from "../lib/agent-loop/types";

/** One approval waiting for an answer. */
export interface ApprovalRequest {
  id: number;
  toolName: string;
  args: Record<string, unknown>;
  risk: string;
  context?: ConfirmContext;
}

export interface ApprovalQueue {
  /** The request on screen, or null. */
  current: ApprovalRequest | null;
  /** Requests waiting behind it. */
  waiting: number;
  request: (
    toolName: string,
    args: Record<string, unknown>,
    risk: string,
    context?: ConfirmContext,
  ) => Promise<ConfirmDecision>;
  /** Answer one request by id; a stale id does nothing. */
  settle: (id: number, decision: ConfirmDecision) => void;
  /** Answer every request (Stop, unmount). */
  settleAll: (decision: ConfirmDecision) => void;
}

const ABORTED: ConfirmDecision = { approve: false, reason: "aborted" };

/**
 * Approvals are shown one at a time, first asked first shown, and each answer
 * goes to the request it was given for. A request whose run stops is
 * withdrawn; unmounting answers everything as aborted.
 */
export function useApprovalQueue(): ApprovalQueue {
  const [queue, setQueue] = useState<ApprovalRequest[]>([]);
  const resolvers = useRef(new Map<number, (d: ConfirmDecision) => void>());
  const nextId = useRef(1);

  const settle = useCallback((id: number, decision: ConfirmDecision) => {
    const resolve = resolvers.current.get(id);
    if (!resolve) return;
    resolvers.current.delete(id);
    setQueue((q) => q.filter((r) => r.id !== id));
    resolve(decision);
  }, []);

  const settleAll = useCallback(
    (decision: ConfirmDecision) => {
      for (const id of [...resolvers.current.keys()]) settle(id, decision);
    },
    [settle],
  );

  const request = useCallback<ApprovalQueue["request"]>(
    (toolName, args, risk, context) =>
      new Promise<ConfirmDecision>((resolve) => {
        const signal = context?.signal;
        if (signal?.aborted) {
          resolve(ABORTED);
          return;
        }
        const id = nextId.current++;
        resolvers.current.set(id, resolve);
        setQueue((q) => [...q, { id, toolName, args, risk, context }]);
        signal?.addEventListener("abort", () => settle(id, ABORTED), {
          once: true,
        });
      }),
    [settle],
  );

  useEffect(() => () => settleAll(ABORTED), [settleAll]);

  return {
    current: queue[0] ?? null,
    waiting: Math.max(0, queue.length - 1),
    request,
    settle,
    settleAll,
  };
}
