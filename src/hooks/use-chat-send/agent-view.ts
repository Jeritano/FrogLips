import type { Message } from "../../types";
import type { ChatSendConfig, CurrentSend } from "./types";

/**
 * Draws one agent run in its chat, at most once per animation frame: the text
 * being written goes to the same bubble as a plain reply, and each finished
 * message to the message list. The bubble is escaped plain text; the message
 * list is redrawn only when a message lands, not for every token.
 *
 * `restore` turns the run's messages back into what the chat shows.
 */
export function agentView(
  send: CurrentSend,
  restore: (snapshot: readonly Message[]) => Message[],
  ui: Pick<ChatSendConfig, "setMessages" | "setStreaming">,
) {
  const { ctrl, isShown } = send;
  /** Text that is not in a finished message yet. */
  let text = "";
  let textFrame = 0;
  /** The run's messages not drawn yet; only the latest snapshot counts. */
  let pending: Message[] | null = null;
  let messagesFrame = 0;

  const drawText = () => {
    textFrame = 0;
    if (ctrl.signal.aborted) return;
    if (isShown()) ui.setStreaming(text);
  };
  const cancelTextFrame = () => {
    if (!textFrame) return;
    cancelAnimationFrame(textFrame);
    textFrame = 0;
  };
  const drawMessages = () => {
    messagesFrame = 0;
    const snap = pending;
    pending = null;
    // This frame can fire after the user stopped the run and sent the next
    // message, whose list an older snapshot must not replace.
    if (ctrl.signal.aborted) return;
    if (!snap || !isShown()) return;
    // Drop this send's preamble and the runner's own system notes; keep stored
    // system rows (a continued chat's summary). The user's turn shows their own
    // words, without the attached memories or document excerpts.
    ui.setMessages(
      restore(snap).filter((m) => m.role !== "system" || m.id != null),
    );
    // The message absorbed the bubble's text. Any text here belongs to the
    // next turn, which has already started writing: keep the bubble then.
    if (text === "") {
      cancelTextFrame();
      ui.setStreaming(undefined);
    }
  };

  return {
    unfinishedText: () => text,
    addText: (delta: string) => {
      text += delta;
      if (!textFrame) textFrame = requestAnimationFrame(drawText);
    },
    /** The connection sends this turn's text again from the start. */
    restartText: () => {
      text = "";
      if (!ctrl.signal.aborted && isShown()) ui.setStreaming("");
    },
    /** Forget the text of an attempt that is given up. */
    discardText: () => {
      text = "";
      cancelTextFrame();
    },
    cancelTextFrame,
    /** A message landed. */
    showMessages: (msgs: Message[]) => {
      // Cleared at once, not in the frame: the next turn's first words may
      // come before it and must not follow the old ones. Also while another
      // chat is open, or they would when the user comes back.
      text = "";
      if (!isShown()) return;
      pending = msgs;
      if (!messagesFrame) messagesFrame = requestAnimationFrame(drawMessages);
    },
    /** Draw what is waiting now, before the reply is saved. */
    flushMessages: () => {
      if (!messagesFrame) return;
      cancelAnimationFrame(messagesFrame);
      drawMessages();
    },
  };
}
