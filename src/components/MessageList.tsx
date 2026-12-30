import { useMemo, useRef } from "react";
import { useCodeBlockButtons } from "../hooks/useCodeBlockButtons";
import type { AgentStatus } from "../lib/agent-loop";
import type { Message } from "../types";
import { AgentWorkingRow } from "./message-list/AgentWorkingRow";
import { FindBar } from "./message-list/FindBar";
import { MessageHistory } from "./message-list/MessageHistory";
import { ModelDivider } from "./message-list/ModelDivider";
import { latestPlan, PlanChecklist } from "./message-list/PlanChecklist";
import { StreamingMessage } from "./message-list/StreamingMessage";
import { useFind } from "./message-list/useFind";
import { useKeepWrapped } from "./message-list/useKeepWrapped";
import { useStickToBottom } from "./message-list/useStickToBottom";
// The colors of highlighted code, as CSS variables that follow the theme.
import "../styles/syntax.css";

interface Props {
  messages: Message[];
  streaming?: string;
  conversationId?: number | null;
  /** Current workspace root (used when pinning at project scope). */
  workspaceRoot?: string | null;
  currentModel?: string | null;
  agentStatus?: AgentStatus;
  /** False while the chat is mounted but hidden behind another page. */
  visible?: boolean;
  onRegenerate?: () => void;
  onEditUser?: (msg: Message) => void;
  /**
   * Invoked when the user confirms a fork from a specific message. The host
   * is expected to call `api.conversationFork`, refresh the conversation
   * list, and switch the active selection to the new fork.
   */
  onFork?: (msg: Message) => void;
}

/** The model of the newest reply in the chat, also when a tool ran after it. */
function lastReplyModel(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.model) return m.model;
  }
  return null;
}

/**
 * The messages of the chat with the reply being written below them. It is
 * drawn again about 60 times a second during a reply, so everything but that
 * reply is kept in memoized parts.
 */
export function MessageList({
  messages,
  streaming,
  conversationId,
  workspaceRoot,
  currentModel,
  agentStatus,
  visible = true,
  onRegenerate,
  onEditUser,
  onFork,
}: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const onWrap = useKeepWrapped({ listRef, messages, conversationId });
  const onListClick = useCodeBlockButtons(workspaceRoot, onWrap);
  const { showJump, jumpToLatest, stopFollowing } = useStickToBottom({
    listRef,
    visible,
    conversationId,
    messageCount: messages.length,
    streaming,
    agentStatus,
  });
  const find = useFind({ listRef, visible, messages, stopFollowing });
  const lastModel = useMemo(() => lastReplyModel(messages), [messages]);
  const plan = useMemo(() => latestPlan(messages), [messages]);

  const showEndFooter =
    messages.length > 0 &&
    streaming === undefined &&
    agentStatus === "idle" &&
    lastModel;

  return (
    <div className="message-list" ref={listRef} onClick={onListClick}>
      {find.open && <FindBar {...find.bar} />}
      {plan && <PlanChecklist plan={plan} />}
      <MessageHistory
        messages={messages}
        conversationId={conversationId}
        workspaceRoot={workspaceRoot}
        scrollContainerRef={listRef}
        forceExpand={find.open}
        onRegenerate={onRegenerate}
        onEditUser={onEditUser}
        onFork={onFork}
      />

      {streaming !== undefined && (
        <>
          {currentModel && lastModel !== currentModel && (
            <ModelDivider
              label={currentModel}
              tone={lastModel === null ? "start" : "change"}
            />
          )}
          <StreamingMessage text={streaming} />
        </>
      )}

      {(agentStatus === "thinking" || agentStatus === "tool") && (
        <AgentWorkingRow
          status={agentStatus}
          progress={`${messages.length}:${streaming?.length ?? 0}`}
        />
      )}

      {showEndFooter && (
        <div className="model-end-footer">
          {currentModel === lastModel ? (
            <>
              Still on <code>{lastModel}</code>
            </>
          ) : currentModel ? (
            <>
              Last response from <code>{lastModel}</code> · now on{" "}
              <code>{currentModel}</code>
            </>
          ) : (
            <>
              Last response from <code>{lastModel}</code>
            </>
          )}
        </div>
      )}

      {showJump && (
        <button
          type="button"
          className="jump-latest-pill"
          data-testid="jump-latest"
          onClick={jumpToLatest}
          title="Jump to latest"
          aria-label="Jump to latest"
        >
          Jump to latest ↓
        </button>
      )}
    </div>
  );
}
