import {
  replyProvenance,
  turnHasExternalContent,
} from "../../lib/auto-memory-trust";
import { logDiag } from "../../lib/diagnostics";
import { buildReplyStat, setReplyStat } from "../../lib/reply-stats";
import { api } from "../../lib/tauri-api";
import { unsavedCodeNote } from "../../lib/unsaved-code";
import type { MemoryMode, Message } from "../../types";
import { rememberFacts } from "./facts";
import type { PlainReply } from "./plain-reply";
import { tmpKey } from "./shared";
import type { SendTarget } from "./target";
import type { ChatSendConfig, CurrentSend } from "./types";

/** Show the speed under a saved reply, and add it to the model's record. */
function noteSpeed(id: number, target: SendTarget, reply: PlainReply) {
  const stat = buildReplyStat(
    target.model,
    reply.startedAt,
    reply.firstDeltaAt,
    performance.now(),
    reply.usage,
    reply.text.length,
  );
  setReplyStat(id, stat);
  if (stat.tokPerSec == null) return;
  void api
    .modelPerfRecord({
      model: target.model,
      backend: target.backend,
      ttft_ms: stat.ttftMs,
      tok_per_sec: stat.tokPerSec,
      completion_tokens: stat.completionTokens ?? 0,
      cold_load: stat.coldLoad,
    })
    .catch(() => {});
}

/** Save a plain reply, or the note that it was stopped before it began, and
 *  add it to the chat when that is still the one on screen. Returns the
 *  message it added. */
export async function savePlainReply(
  send: CurrentSend,
  target: SendTarget,
  reply: PlainReply,
  o: { memoryMode: MemoryMode; documentsUsed: boolean },
  config: Pick<
    ChatSendConfig,
    | "agentAvailable"
    | "setMessages"
    | "setErr"
    | "onUnsavedCode"
    | "onMemoriesChanged"
  >,
): Promise<Message | undefined> {
  const { conv, isShown } = send;
  let added: Message | undefined;
  const add = (msg: Message) => {
    if (!isShown()) return;
    setMessages((m) => [...m, msg]);
    added = msg;
  };
  const { setMessages, setErr } = config;
  // Whether this turn's context held attached files, images, document excerpts
  // or tool output. Saved with the reply, so the chat is judged the same way
  // after it is reopened.
  const external = turnHasExternalContent({
    text: send.text,
    history: send.baseHistory,
    images: send.images,
    ragUsed: o.documentsUsed,
  });
  const record = replyProvenance(external);
  const row = (content: string): Message => ({
    _tmpKey: tmpKey(),
    conversation_id: conv.id,
    role: "assistant",
    content,
    model: target.model,
    provenance: record,
  });
  const save = (content: string) =>
    api.addMessage(conv.id, "assistant", content, target.model, null, record);

  if (reply.text) {
    // The database gets the model's own words; the note that they were cut off
    // is only shown, or the model would read it as its own later.
    const asst = row(
      !reply.aborted
        ? reply.text
        : reply.text +
            (reply.truncatedAtCap
              ? "\n\n[Response truncated at the 256 KB limit — send a follow-up to continue.]"
              : "\n\n[stopped]"),
    );
    if (!isShown()) {
      // Another chat is open: saved in its own chat, shown nowhere.
      save(reply.text).catch((err) =>
        logDiag({
          level: "warn",
          source: "chat-stream",
          message: "background addMessage (stale conv) failed",
          detail: err,
        }),
      );
    } else {
      try {
        const id = await save(reply.text);
        asst.id = id;
        noteSpeed(id, target, reply);
      } catch (e) {
        if (isShown()) setErr(`Failed to save response: ${e}`);
      }
      add(asst);
      if (isShown() && !reply.aborted)
        config.onUnsavedCode?.(
          unsavedCodeNote({
            reply: reply.text,
            userText: send.text,
            mode: config.agentAvailable ? "agent-off" : "agent-unavailable",
          }),
        );
    }
    void rememberFacts(send, reply.text, {
      mode: o.memoryMode,
      external,
      source: "chat",
      onAdded: config.onMemoriesChanged,
    });
  } else if (reply.aborted) {
    const tombstone = row("[stopped before response]");
    if (!isShown()) {
      save(tombstone.content).catch((err) =>
        logDiag({
          level: "warn",
          source: "chat-window",
          message: "background addMessage tombstone (stale conv) failed",
          detail: err,
        }),
      );
      return added;
    }
    try {
      tombstone.id = await save(tombstone.content);
    } catch (err) {
      logDiag({
        level: "warn",
        source: "chat-window",
        message: "failed to persist abort tombstone — message stays unsaved",
        detail: err,
      });
    }
    add(tombstone);
  } else if (reply.ended && isShown()) {
    setErr(
      "The model sent back an empty reply. Your message was kept — send again to retry.",
    );
  }
  return added;
}
