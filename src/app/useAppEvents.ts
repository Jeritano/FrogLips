import { useEffect } from "react";
import type { Conversation } from "../types";
import { VIEW_IDS, type ViewId } from "./view-id";

/**
 * Requests from parts of the app that do not know which page is shown: go to a
 * page (cards on the empty chat) or open a chat (hits in the history search).
 * A page or chat that does not exist is ignored.
 */
export function useAppEvents({
  setView,
  conversationsRef,
  openChat,
}: {
  setView: (v: ViewId) => void;
  conversationsRef: React.RefObject<Conversation[]>;
  openChat: (c: Conversation) => void;
}): void {
  useEffect(() => {
    const handler = (e: Event) => {
      const v = (e as CustomEvent<{ view?: string }>).detail?.view as
        | ViewId
        | undefined;
      if (v && VIEW_IDS.includes(v)) setView(v);
    };
    window.addEventListener("froglips:navigate", handler);
    return () => window.removeEventListener("froglips:navigate", handler);
  }, [setView]);

  useEffect(() => {
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ id?: number }>).detail?.id;
      if (typeof id !== "number") return;
      const c = conversationsRef.current.find((x) => x.id === id);
      if (c) openChat(c);
    };
    window.addEventListener("froglips:open-conversation", handler);
    return () =>
      window.removeEventListener("froglips:open-conversation", handler);
  }, [conversationsRef, openChat]);
}
