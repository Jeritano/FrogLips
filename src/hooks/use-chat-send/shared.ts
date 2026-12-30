/** The agent loop is the largest first-party module: loaded on the first
 *  agent-mode send, and from the module cache after that. */
export const loadAgentLoop = () => import("../../lib/agent-loop");

export function tmpKey(): string {
  return `tmp:${crypto.randomUUID()}`;
}

/** A stream that gave up by itself: a user Stop aborts the send's own signal,
 *  an idle watchdog does not (WKWebView reports it as a plain AbortError). */
export function isStallError(e: unknown): boolean {
  return (
    (e instanceof Error &&
      (e.name === "AbortError" || e.name === "TimeoutError")) ||
    /\baborted\b/i.test(String(e))
  );
}

export const STALL_MESSAGE =
  "The model stream stalled and was stopped (no response for a while). Your message was kept — send again to retry. Cloud models can take a bit to start; a retry usually works.";
