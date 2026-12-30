import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  emptyParams,
  parseConversationParams,
  serializeConversationParams,
} from "../../lib/conversation-params";
import { api } from "../../lib/tauri-api";
import type { Conversation, ConversationParams } from "../../types";

/**
 * The model parameters of the open chat (temperature, top-p, max tokens,
 * system prompt) and whether their panel is open. All empty = the defaults.
 */
export function useConversationParams(
  conversation: Conversation | null,
  convRef: RefObject<Conversation | null>,
  setErr: (message: string) => void,
) {
  const [convParams, setConvParams] = useState<ConversationParams>(emptyParams);
  const [showParams, setShowParams] = useState(false);
  /** Params saved from this window; a `conversation` object may predate them. */
  const savedRef = useRef(new Map<number, string | null>());

  useEffect(() => {
    const saved = conversation
      ? savedRef.current.get(conversation.id)
      : undefined;
    setConvParams(
      parseConversationParams(
        saved !== undefined ? saved : conversation?.params,
      ),
    );
    setShowParams(false);
  }, [conversation?.id]);

  /** Used at once; a failed save is shown and keeps what was typed, so it can
   *  be saved again. Without a chat they wait for the first message. */
  const saveConvParams = useCallback(async (next: ConversationParams) => {
    setConvParams(next);
    const conv = convRef.current;
    if (!conv) return;
    try {
      const params = serializeConversationParams(next);
      await api.updateConversationParams(conv.id, params);
      savedRef.current.set(conv.id, params);
    } catch (e) {
      setErr(`Failed to save conversation parameters: ${e}`);
    }
  }, []);

  return { convParams, saveConvParams, showParams, setShowParams };
}
