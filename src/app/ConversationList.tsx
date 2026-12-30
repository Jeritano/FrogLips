import { useState } from "react";
import { MessageSquare, Search } from "lucide-react";
import { EmptyState } from "../components/EmptyState";
import type { UseConversationsResult } from "../hooks/useConversations";
import type { Conversation } from "../types";
import { ConversationMenu, type MenuTarget } from "./ConversationMenu";
import { ConversationRow } from "./ConversationRow";

/** The chats in the sidebar, each branch under the chat it came from. */
export function ConversationList({
  list,
  currentId,
  onOpen,
  onError,
}: {
  list: UseConversationsResult;
  /** The chat that is open. */
  currentId: number | null;
  onOpen: (c: Conversation) => void;
  onError: (message: string) => void;
}) {
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  return (
    <>
      <ul className="conv-list" data-testid="conv-list">
        {list.orderedConversations.length === 0 && (
          <li className="conv-list-empty" data-testid="conv-list-empty">
            {list.conversations.length === 0 ? (
              <EmptyState
                icon={<MessageSquare size={24} />}
                heading="No conversations yet"
                sub="Start a new chat to begin — your threads will appear here."
              />
            ) : (
              <EmptyState
                icon={<Search size={24} />}
                heading="No matches"
                sub="No conversations match your search."
              />
            )}
          </li>
        )}
        {list.orderedConversations.map(({ conv, depth }) => (
          <ConversationRow
            key={conv.id}
            conv={conv}
            depth={depth}
            active={currentId === conv.id}
            list={list}
            onOpen={() => onOpen(conv)}
            onMenu={(x, y) => setMenu({ conv, x, y })}
          />
        ))}
      </ul>
      {menu && (
        <ConversationMenu
          target={menu}
          list={list}
          onError={onError}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  );
}
