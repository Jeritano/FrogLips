import { rejectionBody } from "../runner-helpers";
import { DENY_MESSAGE_BY_REASON } from "./run-approvals";

/** Tool result returned to the loop when a Stop cancels an in-flight tool. */
const ABORTED_TOOL_RESULT = JSON.stringify({
  ok: false,
  kind: "aborted",
  message:
    "Tool cancelled by the user (Stop). The underlying operation may still be finishing in the background.",
});

/** The result of a call that Stop kept from starting. */
export const notStartedResult = (): string =>
  rejectionBody("permission_denied", DENY_MESSAGE_BY_REASON.aborted);

/**
 * Race a tool against the run's Stop, so a Stop during a long tool
 * (http_request, web_fetch, browser_*) ends the wait at once. The real promise
 * settles in the background, its rejection ignored; tools that can cancel
 * their work do so through the same signal. A normal rejection is passed on.
 * A call that never settles is bounded by `executeTool` itself
 * (`TOOL_CALL_CEILING_MS` in dispatch.ts), which resolves with a `timeout`
 * result, so the loop also moves on when no Stop comes.
 */
export function abortableToolResult(
  p: Promise<string>,
  signal: AbortSignal,
): Promise<string> {
  return settleOnAbort(p, signal, ABORTED_TOOL_RESULT);
}

/** Resolve with `aborted` as soon as `signal` fires; a later result or
 *  rejection of `p` is ignored. */
export function settleOnAbort<T>(
  p: Promise<T>,
  signal: AbortSignal,
  aborted: T,
): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(aborted);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(aborted);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (r) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(r);
      },
      (e) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
    // If we resolve early via abort, the real promise may still reject later —
    // swallow it so it doesn't surface as an unhandled rejection.
    p.catch(() => {});
  });
}
