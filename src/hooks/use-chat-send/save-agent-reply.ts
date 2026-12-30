import { logDiag } from "../../lib/diagnostics";
import { api } from "../../lib/tauri-api";
import type { Message, MessageProvenance } from "../../types";
import { tmpKey } from "./shared";
import type { ChatSendConfig, CurrentSend } from "./types";

/** Save an agent run's final answer, and give the message on screen its id. */
export async function saveAgentReply(
  send: CurrentSend,
  reply: string,
  record: MessageProvenance,
  ui: Pick<ChatSendConfig, "setMessages" | "setErr">,
) {
  const { conv, status, isShown } = send;
  // With another chat open the reply is still saved in its own chat, but must
  // not appear in the one on screen. Nothing waits for that save.
  if (!isShown()) {
    api
      .addMessage(conv.id, "assistant", reply, status.model, null, record)
      .catch((err) =>
        logDiag({
          level: "warn",
          source: "agent-loop",
          message: "background addMessage (stale conv) failed",
          detail: err,
        }),
      );
    return;
  }
  try {
    const id = await api.addMessage(
      conv.id,
      "assistant",
      reply,
      status.model,
      null,
      record,
    );
    if (!isShown()) return;
    ui.setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last && !last.id && last._tmpKey) {
        return [...prev.slice(0, -1), { ...last, id, provenance: record }];
      }
      return prev;
    });
  } catch (e) {
    if (isShown()) ui.setErr(`Failed to save response: ${e}`);
  }
}

/** Keep what a run wrote before the user stopped it, as plain chat does.
 *  Without a reply the next turn would also carry this question again, still
 *  unanswered. */
export async function saveStoppedReply(
  send: CurrentSend,
  partial: string,
  setMessages: ChatSendConfig["setMessages"],
) {
  const { conv, status } = send;
  const stopped: Message = {
    _tmpKey: tmpKey(),
    conversation_id: conv.id,
    role: "assistant",
    content: partial ? `${partial}\n\n[stopped]` : "[stopped before response]",
    model: status.model,
  };
  try {
    stopped.id = await api.addMessage(
      conv.id,
      "assistant",
      partial || stopped.content,
      status.model,
    );
  } catch (err) {
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: "a stopped reply could not be saved",
      detail: err,
    });
  }
  if (send.isShown()) setMessages((m) => [...m, stopped]);
}
