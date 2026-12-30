import { useLayoutEffect, useRef, useState } from "react";
import { ExternalLink, Pin, Tag, Trash2 } from "lucide-react";
import { useDismiss } from "../hooks/useDismiss";
import type { UseConversationsResult } from "../hooks/useConversations";
import { api } from "../lib/tauri-api";
import type { Conversation } from "../types";

/** The chat a menu was opened on, and where the click was. */
export interface MenuTarget {
  conv: Conversation;
  x: number;
  y: number;
}

/** Right-click menu of a chat in the sidebar. */
export function ConversationMenu({
  target,
  list,
  onError,
  onClose,
}: {
  target: MenuTarget;
  list: UseConversationsResult;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const { conv, x, y } = target;
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, onClose);
  // Opened at the click it could reach past the window's edge: measured once
  // drawn, then moved back in.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const M = 8; // keep an 8px gutter from each edge
    const r = el.getBoundingClientRect();
    const left = Math.max(M, Math.min(x, window.innerWidth - r.width - M));
    const top = Math.max(M, Math.min(y, window.innerHeight - r.height - M));
    setPos({ top, left });
  }, [x, y]);

  return (
    <>
      {/* Covers the app, so a click of either button anywhere else closes the
          menu. */}
      <div
        className="conv-context-backdrop"
        data-testid="conv-context-backdrop"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={ref}
        className="conv-context-menu"
        role="menu"
        data-testid="conv-context-menu"
        style={{
          top: pos?.top ?? y,
          left: pos?.left ?? x,
          // Not shown until it is where it belongs.
          visibility: pos ? "visible" : "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-pin"
          onClick={(e) => {
            void list.togglePin(conv, e);
            onClose();
          }}
        >
          <Pin size={16} /> {conv.pinned ? "Unpin" : "Pin"}
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-tag"
          onClick={(e) => {
            list.startTagEdit(conv, e);
            onClose();
          }}
        >
          <Tag size={16} /> Edit tags…
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-detach"
          onClick={(e) => {
            e.stopPropagation();
            // A chat that already has a window gets that one brought forward.
            api.openConversationWindow(conv.id, conv.title).catch((err) => {
              onError(`Failed to open window: ${err}`);
            });
            onClose();
          }}
        >
          <ExternalLink size={16} /> Open in new window
        </button>
        <div className="conv-context-divider" role="separator" />
        {/* No second click to confirm: the notice that follows offers Undo. */}
        <button
          type="button"
          role="menuitem"
          data-testid="ctx-delete"
          className="conv-context-danger"
          onClick={(e) => {
            e.stopPropagation();
            void list.deleteConv(conv.id);
            onClose();
          }}
        >
          <Trash2 size={16} /> Delete
        </button>
      </div>
    </>
  );
}
