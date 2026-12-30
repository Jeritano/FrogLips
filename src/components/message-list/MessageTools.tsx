import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Check, GitBranch, Pin, RotateCw } from "lucide-react";
import { copyShownText } from "../../lib/copy-text";
import { getReplyStat, subscribeReplyStats } from "../../lib/reply-stats";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import type { MemoryScope, Message } from "../../types";
import { answerText } from "./message-content";

/** Copy, and for the last exchange Regenerate or Edit. */
export function MessageActions({
  msg,
  isLast,
  isLastUser,
  onRegenerate,
  onEditUser,
}: {
  msg: Message;
  isLast: boolean;
  isLastUser: boolean;
  onRegenerate?: () => void;
  onEditUser?: (m: Message) => void;
}) {
  const [copied, setCopied] = useState(false);
  if (msg.role !== "assistant" && msg.role !== "user") return null;
  return (
    <div className="msg-actions">
      <button
        className="msg-action"
        title="Copy message text"
        onClick={async () => {
          const ok = await copyShownText(answerText(msg));
          if (ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }
        }}
      >
        {copied ? (
          <>
            <Check size={16} /> Copied
          </>
        ) : (
          "Copy"
        )}
      </button>
      {msg.role === "assistant" && isLast && onRegenerate && (
        <button
          className="msg-action"
          title="Regenerate response"
          onClick={onRegenerate}
        >
          <RotateCw size={16} /> Regenerate
        </button>
      )}
      {msg.role === "user" && isLastUser && onEditUser && (
        <button
          className="msg-action"
          title="Edit and retry"
          onClick={() => onEditUser(msg)}
        >
          Edit
        </button>
      )}
    </div>
  );
}

/**
 * "Fork from here", on the user's own messages. Asks for a second click, so a
 * stray one makes no chat: the app's webview has no `window.confirm()`.
 */
export function ForkButton({
  msg,
  onFork,
}: {
  msg: Message;
  onFork: (m: Message) => void;
}) {
  const confirmer = useTwoClickConfirm();
  const id = String(msg.id);
  const armed = confirmer.armed === id;
  const handle = useCallback(() => {
    confirmer.request(id, () => onFork(msg));
  }, [confirmer, id, msg, onFork]);
  return (
    <button
      type="button"
      data-testid="fork-btn"
      className="fork-btn"
      onClick={handle}
      title={
        armed
          ? "Click again to confirm forking from this message"
          : "Fork from here — start a new conversation seeded with messages up to this point"
      }
      aria-label={armed ? "Click again to confirm fork" : "Fork from here"}
    >
      {armed ? (
        "Click again to confirm"
      ) : (
        <>
          <GitBranch size={16} /> Fork from here
        </>
      )}
    </button>
  );
}

interface PinControlProps {
  msg: Message;
  rowKey: string;
  isPinned: boolean;
  isPinning: boolean;
  onPin: (m: Message, key: string, scope: MemoryScope) => void;
  canPinProject: boolean;
  canPinConversation: boolean;
}

/**
 * Saves the message to memory, for the chosen scope: this chat unless changed,
 * so a one-off pin does not reach every chat. Before the chat has been saved,
 * the narrowest scope there is.
 */
export function PinControl({
  msg,
  rowKey,
  isPinned,
  isPinning,
  onPin,
  canPinProject,
  canPinConversation,
}: PinControlProps) {
  const defaultScope: MemoryScope = canPinConversation
    ? "conversation"
    : canPinProject
      ? "project"
      : "global";
  const [scope, setScope] = useState<MemoryScope>(defaultScope);
  // The chosen scope may no longer be there, e.g. without a workspace.
  useEffect(() => {
    if (scope === "conversation" && !canPinConversation) setScope(defaultScope);
    if (scope === "project" && !canPinProject) setScope(defaultScope);
  }, [canPinConversation, canPinProject, defaultScope, scope]);

  return (
    <span className="pin-control">
      <select
        data-testid="pin-scope"
        className="pin-scope"
        value={scope}
        onChange={(e) => setScope(e.target.value as MemoryScope)}
        disabled={isPinning || isPinned}
        title="Where the pinned text is remembered"
        aria-label="Where the pinned text is remembered"
      >
        <option value="global">All chats</option>
        <option value="project" disabled={!canPinProject}>
          This project
        </option>
        <option value="conversation" disabled={!canPinConversation}>
          This chat
        </option>
      </select>
      <button
        data-testid="pin-btn"
        className={`pin-btn ${isPinned ? "pinned" : ""}`}
        onClick={() => onPin(msg, rowKey, scope)}
        disabled={isPinning || isPinned}
        title={isPinned ? "Saved to memory" : "Pin to memory"}
        aria-label="Pin to memory"
      >
        {isPinning ? (
          <span
            className="mb-spinner"
            style={{ width: 10, height: 10, borderWidth: 1.5 }}
          />
        ) : isPinned ? (
          <Pin size={14} fill="currentColor" />
        ) : (
          <Pin size={14} />
        )}
      </button>
    </span>
  );
}

/** How fast the reply came: "42.3 tok/s · TTFT 180ms · 512 tok", with a badge
 *  when the model had to be loaded first. The numbers arrive after the reply
 *  was saved, so it waits for them. */
export function ReplyStatFooter({ msg }: { msg: Message }) {
  const stat = useSyncExternalStore(subscribeReplyStats, () =>
    getReplyStat(msg.id),
  );
  if (!stat || msg.role !== "assistant") return null;
  return (
    <div className="reply-stat" data-testid="reply-stat">
      {stat.tokPerSec != null && <span>{stat.tokPerSec} tok/s</span>}
      <span>
        TTFT{" "}
        {stat.ttftMs >= 1000
          ? `${(stat.ttftMs / 1000).toFixed(1)}s`
          : `${stat.ttftMs}ms`}
      </span>
      {stat.completionTokens != null && (
        <span>{stat.completionTokens} tok</span>
      )}
      {stat.coldLoad && (
        <span
          className="reply-stat-cold"
          title="The model was loaded from disk for this reply — TTFT reflects the reload, not the model's speed."
        >
          cold load
        </span>
      )}
    </div>
  );
}
