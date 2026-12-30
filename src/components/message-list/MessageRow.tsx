import { memo } from "react";
import type { MemoryScope, Message } from "../../types";
import {
  AssistantContent,
  AssistantToolCallContent,
  UserContent,
} from "./message-content";
import {
  ForkButton,
  MessageActions,
  PinControl,
  ReplyStatFooter,
} from "./MessageTools";
import { ModelDivider, type Divider } from "./ModelDivider";

interface RowProps {
  msg: Message;
  divider: Divider | null;
  isLast: boolean;
  /** True iff this is the most recent user-role message in the list. */
  isLastUser: boolean;
  isPinned: boolean;
  isPinning: boolean;
  onPin: (m: Message, key: string, scope: MemoryScope) => void;
  rowKey: string;
  /** Whether the project scope option is selectable in the pin dropdown. */
  canPinProject: boolean;
  /** Whether the conversation scope option is selectable in the pin dropdown. */
  canPinConversation: boolean;
  onRegenerate?: () => void;
  onEditUser?: (m: Message) => void;
  /** Whether fork-from-here is currently offered (needs persisted msg + conv). */
  canFork: boolean;
  onFork?: (m: Message) => void;
}

/** One message, with the divider above it where the model changed. Memoized, so
 *  a new message does not draw all the earlier ones again. */
export const MessageRow = memo(function MessageRow({
  msg,
  divider,
  isLast,
  isLastUser,
  isPinned,
  isPinning,
  onPin,
  rowKey,
  canPinProject,
  canPinConversation,
  onRegenerate,
  onEditUser,
  canFork,
  onFork,
}: RowProps) {
  // The Tool History panel shows these; the list has no rows for them.
  if (msg.role === "tool") return null;

  if (msg.role === "assistant" && msg.tool_calls?.length) {
    // Its calls are shown there too; here only what it wrote.
    return <AssistantToolCallContent content={msg.content ?? ""} />;
  }

  const isUser = msg.role === "user";
  return (
    <>
      {divider && <ModelDivider {...divider} />}
      <div
        className={`message ${msg.role}`}
        data-testid={`message-${msg.role}`}
      >
        {isUser ? (
          <UserContent content={msg.content} />
        ) : (
          <AssistantContent content={msg.content} />
        )}
        <div className="message-tools">
          {!isUser && <ReplyStatFooter msg={msg} />}
          <MessageActions
            msg={msg}
            isLast={isLast}
            isLastUser={isLastUser}
            onRegenerate={onRegenerate}
            onEditUser={onEditUser}
          />
          <PinControl
            msg={msg}
            rowKey={rowKey}
            isPinned={isPinned}
            isPinning={isPinning}
            onPin={onPin}
            canPinProject={canPinProject}
            canPinConversation={canPinConversation}
          />
          {isUser && canFork && onFork && (
            <ForkButton msg={msg} onFork={onFork} />
          )}
        </div>
      </div>
    </>
  );
});
