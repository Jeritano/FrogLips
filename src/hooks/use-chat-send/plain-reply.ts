import { logDiag } from "../../lib/diagnostics";
import {
  inferenceGate,
  shouldBypassInferenceGate,
} from "../../lib/inference-gate";
import type { ReplyUsage } from "../../lib/mlx-client";
import type { Message } from "../../types";
import {
  fitPlainHistory,
  openPlainStream,
  type PlainRequest,
} from "./plain-stream";
import { STALL_MESSAGE, isStallError } from "./shared";
import type { ChatSendConfig, CurrentSend } from "./types";

/** Characters of one reply; the rest is dropped. */
const REPLY_MAX = 262_144;

const abortError = () => new DOMException("aborted", "AbortError");

/** A plain reply as far as it came, with what its speed is worked out from. */
export interface PlainReply {
  text: string;
  /** Stopped by the user, or cut at {@link REPLY_MAX}. */
  aborted: boolean;
  truncatedAtCap: boolean;
  /** The model finished by itself. */
  ended: boolean;
  startedAt: number;
  firstDeltaAt: number | null;
  usage: ReplyUsage | undefined;
}

/** Stream a plain reply into the chat's bubble. Shows an error instead of
 *  throwing one, and frees the chat for the next send when it returns. */
export async function streamPlainReply(
  send: CurrentSend,
  request: PlainRequest,
  history: Message[],
  ui: Pick<ChatSendConfig, "setStreaming" | "setErr">,
): Promise<PlainReply> {
  const { ctrl, status, isShown } = send;
  const { model, backend } = request.target;
  const reply: PlainReply = {
    text: "",
    aborted: false,
    truncatedAtCap: false,
    ended: false,
    startedAt: performance.now(),
    firstDeltaAt: null,
    usage: undefined,
  };
  // Tokens wait here and join the text once per animation frame: growing a
  // string and redrawing for each one is too slow at 100+ tokens a second.
  const pending: string[] = [];
  let received = 0;
  let frame = 0;
  const takePending = () => {
    if (!pending.length) return;
    reply.text += pending.join("");
    pending.length = 0;
  };
  const draw = () => {
    frame = 0;
    takePending();
    if (!send.isLatest()) return;
    send.setLiveReply(reply.text);
    if (isShown()) ui.setStreaming(reply.text);
  };

  const fitted = fitPlainHistory(history, model, request.contextTokens);
  // A model on this Mac shares it with agent runs and their helpers, so a
  // reply waits for its turn and keeps it until the stream has ended. Cloud
  // models need none.
  const needsPermit = !shouldBypassInferenceGate(model, backend);
  let permitHeld = false;
  if (needsPermit) {
    try {
      await inferenceGate.acquire(ctrl.signal);
      permitHeld = true;
    } catch {
      // Stopped while waiting: no turn was taken, and none is given back.
      reply.aborted = true;
    }
  }
  try {
    if (needsPermit && !permitHeld) throw abortError();
    // Earlier agent tool results go out fenced, and role tokens inert in every
    // message, as on the agent path. The shown history is unchanged. Loaded on
    // demand: the agent layer stays out of the boot chunk.
    const { wireHistory } = await import("../../lib/agent-loop/wire-messages");
    const wire = wireHistory(fitted);
    // Stopped or replaced while getting here: send nothing. A custom backend
    // cannot cancel a request it has not registered yet.
    if (ctrl.signal.aborted) throw abortError();
    for await (const chunk of openPlainStream(
      request,
      status,
      wire,
      ctrl.signal,
    )) {
      if (chunk.done) {
        // Ollama's last frame carries exact token counts and timings.
        reply.usage = chunk.usage;
        break;
      }
      if (reply.firstDeltaAt == null && chunk.delta) {
        reply.firstDeltaAt = performance.now();
      }
      pending.push(chunk.delta);
      received += chunk.delta.length;
      if (received > REPLY_MAX) {
        logDiag({
          level: "warn",
          source: "chat-send",
          message: `streaming response hit ACC_MAX (${REPLY_MAX} bytes) — truncated`,
          detail: { backend: status.backend, model: status.model },
        });
        reply.truncatedAtCap = true;
        ctrl.abort();
        break;
      }
      if (!frame) frame = requestAnimationFrame(draw);
    }
    reply.ended = true;
  } catch (e) {
    if (ctrl.signal.aborted) {
      reply.aborted = true;
    } else if (isShown()) {
      logDiag({
        level: "error",
        source: "chat-stream",
        message: "streaming chat failed",
        detail: e,
      });
      ui.setErr(
        isStallError(e)
          ? STALL_MESSAGE
          : `The model stopped responding: ${e}. Send again to retry.`,
      );
    }
  } finally {
    if (permitHeld) inferenceGate.release();
    // The stream can end with tokens that no frame has taken yet.
    takePending();
    if (frame) cancelAnimationFrame(frame);
    // Some clients end a stopped stream normally instead of throwing.
    if (ctrl.signal.aborted) reply.aborted = true;
    // Hides the bubble, also when another chat is open by now. The text shows
    // as a normal message once it is saved.
    if (send.finish()) ui.setStreaming(undefined);
  }
  return reply;
}
