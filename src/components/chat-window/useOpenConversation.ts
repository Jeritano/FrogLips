import { useEffect, useRef, useState, type RefObject } from "react";
import { useEvent } from "../../hooks/useEvent";
import { NEW_CHAT_TITLE } from "../../lib/chat-title";
import { serializeConversationParams } from "../../lib/conversation-params";
import { logDiag } from "../../lib/diagnostics";
import { api } from "../../lib/tauri-api";
import type { Conversation, ConversationParams, Message } from "../../types";

/**
 * The messages of the open chat, and the chat itself when the first message
 * has yet to create it.
 */
export function useOpenConversation({
  conversation,
  convRef,
  model,
  convParams,
  setErr,
  onOtherChat,
  onConversationCreated,
}: {
  conversation: Conversation | null;
  /** Set here to the chat on screen, for code that goes on after an await. */
  convRef: RefObject<Conversation | null>;
  /** The active model, noted on a new chat. */
  model: string | null;
  convParams: ConversationParams;
  setErr: (message: string) => void;
  /** Another chat is on screen now; not called for the chat a send just
   *  created for itself. */
  onOtherChat: (id: number | undefined) => void;
  onConversationCreated: (c: Conversation) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const creatingRef = useRef<Promise<Conversation> | null>(null);
  /** The chat this window's own send just created. */
  const createdIdRef = useRef<number | null>(null);
  const shownIdRef = useRef<number | null>(conversation?.id ?? null);

  useEffect(() => {
    convRef.current = conversation;
    // Switching away and back quickly must not show the messages of an older
    // fetch: the cleanup makes every fetch but the latest be dropped.
    let ignore = false;
    const ownNewChat =
      shownIdRef.current === null &&
      conversation != null &&
      conversation.id === createdIdRef.current;
    if (shownIdRef.current !== (conversation?.id ?? null) && !ownNewChat) {
      onOtherChat(conversation?.id);
    }
    shownIdRef.current = conversation?.id ?? null;
    createdIdRef.current = null;
    if (conversation) {
      api
        .listMessages(conversation.id)
        .then((msgs) => {
          if (ignore) return;
          // The send that created this chat may already show a message this
          // fetch was too early to see; keep it.
          const loaded = new Set(msgs.map((m) => m.id));
          setMessages((prev) =>
            prev.some(
              (m) =>
                m.conversation_id === conversation.id &&
                (m.id == null || !loaded.has(m.id)),
            )
              ? prev
              : msgs,
          );
        })
        .catch((e) => {
          if (!ignore) setErr(String(e));
        });
    } else {
      setMessages([]);
    }
    return () => {
      ignore = true;
    };
  }, [conversation?.id]);

  // A new name reaches what the next message is sent with.
  useEffect(() => {
    if (conversation && convRef.current?.id === conversation.id) {
      convRef.current = { ...convRef.current, title: conversation.title };
    }
  }, [conversation?.id, conversation?.title]);

  /** The open chat, created now if there is none. */
  const ensureConversation = useEvent(async (): Promise<Conversation> => {
    if (convRef.current) return convRef.current;
    if (creatingRef.current) return creatingRef.current;
    const promise = (async () => {
      const title = NEW_CHAT_TITLE;
      const id = await api.createConversation(title, model);
      const c: Conversation = {
        id,
        title,
        model,
        created_at: Math.floor(Date.now() / 1000),
      };
      // Params set before the chat existed move onto its row.
      const params = serializeConversationParams(convParams);
      if (params != null) {
        c.params = params;
        try {
          await api.updateConversationParams(id, params);
        } catch (e) {
          setErr(`Failed to save conversation parameters: ${e}`);
        }
      }
      createdIdRef.current = id;
      convRef.current = c;
      onConversationCreated(c);
      return c;
    })();
    creatingRef.current = promise;
    try {
      return await promise;
    } finally {
      creatingRef.current = null;
    }
  });

  /** Picks up messages that another window or a flow saved to this chat. */
  const refreshMessages = useEvent(() => {
    const conv = convRef.current;
    if (!conv) return;
    api
      .listMessages(conv.id)
      .then((rows) => {
        if (convRef.current?.id !== conv.id) return;
        setMessages((prev) => {
          const known = new Set(prev.map((m) => m.id));
          const unseen = rows.some((r) => !known.has(r.id));
          // A send that started during the fetch has a row without an id yet.
          const sending = prev.some((m) => m.role === "user" && m.id == null);
          return unseen && !sending ? rows : prev;
        });
      })
      .catch((e) =>
        logDiag({
          level: "warn",
          source: "chat-window",
          message: "listMessages on return to chat failed",
          detail: e,
        }),
      );
  });

  return { messages, setMessages, ensureConversation, refreshMessages };
}
