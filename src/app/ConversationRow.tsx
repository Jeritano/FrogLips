import { Pin } from "lucide-react";
import type { UseConversationsResult } from "../hooks/useConversations";
import { parseTags } from "../lib/conversation-tags";
import type { Conversation } from "../types";

/** Enter saves an inline field, Escape leaves it as it was. */
const saveOrCancel =
  (save: () => void, cancel: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  };

/** One chat in the sidebar, with its title and tags editable in place. */
export function ConversationRow({
  conv: c,
  depth,
  active,
  list,
  onOpen,
  onMenu,
}: {
  conv: Conversation;
  /** How deep in a tree of branches; 0 for a chat of its own. */
  depth: number;
  active: boolean;
  list: UseConversationsResult;
  onOpen: () => void;
  onMenu: (x: number, y: number) => void;
}) {
  const tags = parseTags(c.tags);
  const renaming = list.editingId === c.id;
  const tagging = list.tagEditingId === c.id;
  return (
    <li
      data-testid="conv-item"
      data-depth={depth}
      data-pinned={c.pinned ? "true" : undefined}
      className={`conv-row-anim${active ? " active" : ""}`}
      onClick={() => {
        if (renaming || tagging) return;
        onOpen();
      }}
      onDoubleClick={(e) => list.startEdit(c, e)}
      onContextMenu={(e) => {
        if (renaming || tagging) return;
        e.preventDefault();
        e.stopPropagation();
        onMenu(e.clientX, e.clientY);
      }}
      title={
        depth > 0
          ? "Branch — forked from another conversation"
          : "Right-click for actions; double-click to rename"
      }
      style={
        depth > 0 ? { paddingLeft: 8 + Math.min(depth, 4) * 14 } : undefined
      }
    >
      {renaming ? (
        <input
          ref={list.editInputRef}
          className="conv-rename"
          value={list.editingTitle}
          onChange={(e) => list.setEditingTitle(e.target.value)}
          onBlur={list.commitEdit}
          onKeyDown={saveOrCancel(list.commitEdit, list.cancelEdit)}
          onClick={(e) => e.stopPropagation()}
          autoFocus
        />
      ) : (
        <span className="conv-title">
          <span className="conv-title-line">
            {c.pinned && (
              <span className="conv-pin-dot" aria-hidden="true" title="Pinned">
                <Pin size={11} />
              </span>
            )}
            {depth > 0 && (
              <span className="conv-branch-marker" aria-hidden="true">
                ↳{" "}
              </span>
            )}
            <span className="conv-title-text">{c.title}</span>
          </span>
          {tagging ? (
            <input
              className="conv-tag-input"
              value={list.tagDraft}
              placeholder="tags, comma-separated"
              onChange={(e) => list.setTagDraft(e.target.value)}
              onBlur={list.commitTagEdit}
              onKeyDown={saveOrCancel(list.commitTagEdit, list.cancelTagEdit)}
              onClick={(e) => e.stopPropagation()}
              autoFocus
            />
          ) : tags.length > 0 ? (
            <span
              className="conv-tags"
              onClick={(e) => list.startTagEdit(c, e)}
              title="Edit tags"
            >
              {tags.map((t) => (
                <span key={t} className="conv-tag-chip">
                  {t}
                </span>
              ))}
            </span>
          ) : null}
        </span>
      )}
    </li>
  );
}
