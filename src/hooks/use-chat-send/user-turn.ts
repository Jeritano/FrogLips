import {
  UNKNOWN_PROVENANCE,
  captureProvenance,
} from "../../lib/agent-loop/pasted-text";
import { api } from "../../lib/tauri-api";
import type { ChatImage, Message, MessageProvenance } from "../../types";
import { tmpKey } from "./shared";

/** Save the user's message and return its row. Rejects when it was not saved.
 *  `base` is the stored record of the message it re-sends or edits. */
export async function saveUserTurn(
  convId: number,
  text: string,
  images: ChatImage[] | undefined,
  base: MessageProvenance | undefined,
): Promise<Message> {
  // What the message holds that the user did not type, kept with it so a
  // resend after a restart is judged the same way.
  const provenance = captureProvenance(text, base);
  const userMsg: Message = {
    _tmpKey: tmpKey(),
    conversation_id: convId,
    role: "user",
    content: text,
    images,
    provenance,
  };
  userMsg.id = await api.addMessage(
    convId,
    "user",
    text,
    null,
    images,
    provenance,
  );
  return userMsg;
}

/** The history a resumed run goes on with: the visible one, without a new user
 *  message, since the original prompt is already in it. */
export function resumedHistory(visible: Message[]): Message[] {
  const history = [...visible];
  // A prompt saved without a record cannot show what was typed.
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user") continue;
    if (!history[i].provenance) {
      history[i] = { ...history[i], provenance: UNKNOWN_PROVENANCE };
    }
    break;
  }
  return history;
}
