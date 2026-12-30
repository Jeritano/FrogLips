import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { wrapAgain, wrappedCode } from "../../lib/code-wrap";
import type { Message } from "../../types";

/**
 * Carries the wrapped code blocks of the reply being written over to the
 * finished one. That is drawn anew, as a message of the list, and can come a
 * moment after the other has gone, once it is saved.
 *
 * Returns what to call after a click on a Wrap button.
 */
export function useKeepWrapped({
  listRef,
  messages,
  conversationId,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  messages: Message[];
  conversationId: number | null | undefined;
}): () => void {
  const wrappedRef = useRef<Map<number, string> | null>(null);

  useLayoutEffect(() => {
    wrappedRef.current = null;
  }, [conversationId]);

  // Before the new message is painted, so its lines do not jump.
  useLayoutEffect(() => {
    if (!wrappedRef.current) return;
    const finished = listRef.current?.querySelectorAll(
      ".message.assistant > .content:not(.streaming-plain)",
    );
    const newest = finished?.[finished.length - 1];
    if (newest && wrapAgain(newest, wrappedRef.current))
      wrappedRef.current = null;
  }, [messages]);

  return useCallback(() => {
    const live = listRef.current?.querySelector(".streaming-plain");
    if (live) wrappedRef.current = wrappedCode(live);
  }, []);
}
