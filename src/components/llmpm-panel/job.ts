import { useSyncExternalStore } from "react";

/* An install or serve goes on when the user leaves this source, so its state
 * is kept outside the panel and a reopened one shows it. */
export interface LlmpmOp {
  busyRepo: string | null;
  progress: string;
  error: string | null;
}
let op: LlmpmOp = { busyRepo: null, progress: "", error: null };
const opListeners = new Set<() => void>();

/** Changes what is known of the job, for every open panel. */
export function setOp(patch: Partial<LlmpmOp>) {
  op = { ...op, ...patch };
  opListeners.forEach((fn) => fn());
}

function subscribeOp(fn: () => void) {
  opListeners.add(fn);
  return () => {
    opListeners.delete(fn);
  };
}

/** The job as it is now. */
export const readOp = () => op;

/** The running install or serve, and what came of the last one. */
export function useLlmpmJob(): LlmpmOp {
  return useSyncExternalStore(subscribeOp, readOp);
}
