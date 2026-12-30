import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type RefObject,
} from "react";
import { logDiag } from "../../lib/diagnostics";
import { saveMemory } from "../../lib/memory-client";
import type { MemoryScope, Message } from "../../types";
import { answerText } from "./message-content";
import { MessageRow } from "./MessageRow";
import type { Divider } from "./ModelDivider";

interface Row {
  msg: Message;
  key: string;
  divider: Divider | null;
}

// Rows are drawn in batches of this many, the newest first; earlier ones come
// with "Show earlier messages". Their heights differ too much to draw only the
// ones in view without upsetting the scrolling.
const WINDOW_SIZE = 150;

function keyFor(m: Message, idx: number): string {
  if (m._tmpKey) return m._tmpKey;
  if (m.id != null) return `id:${m.id}`;
  return `idx:${idx}`;
}

interface Props {
  messages: Message[];
  conversationId?: number | null;
  workspaceRoot?: string | null;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Find is open: every row is drawn, so it can mark and show each match. */
  forceExpand?: boolean;
  onRegenerate?: () => void;
  onEditUser?: (m: Message) => void;
  onFork?: (m: Message) => void;
}

/**
 * The saved messages of the chat. Memoized apart from the reply being written,
 * which changes about 60 times a second: these are drawn again only when a
 * message is added or changed.
 */
export const MessageHistory = memo(function MessageHistory({
  messages,
  conversationId,
  workspaceRoot,
  scrollContainerRef,
  forceExpand,
  onRegenerate,
  onEditUser,
  onFork,
}: Props) {
  const [pinned, setPinned] = useState<Set<string>>(new Set());
  const [pinning, setPinning] = useState<string | null>(null);
  // How many of the oldest rows are behind "Show earlier messages". Null until
  // the user asks for more: only the newest ones show.
  const [hiddenCount, setHiddenCount] = useState<number | null>(null);

  useEffect(() => {
    setHiddenCount(null);
  }, [conversationId]);

  const rows = useMemo<Row[]>(() => {
    let prev: string | null = null;
    const out: Row[] = [];
    messages.forEach((m, i) => {
      // Tool calls and their results are shown only in the Tool History panel:
      // a long run would bury the answer. A turn that wrote text as well keeps
      // its text.
      if (m.role === "tool") return;
      if (m.role === "assistant" && m.tool_calls?.length && !m.content?.trim())
        return;
      let divider: Divider | null = null;
      if (m.role === "assistant" && m.model && !m.tool_calls?.length) {
        if (prev === null) divider = { label: m.model, tone: "start" };
        else if (prev !== m.model) divider = { label: m.model, tone: "change" };
        prev = m.model;
      }
      out.push({ msg: m, key: keyFor(m, i), divider });
    });
    return out;
  }, [messages]);

  // Limited, so a history that got shorter (a regenerate removes messages)
  // cannot end up hidden as a whole.
  const maxHidden = Math.max(0, rows.length - WINDOW_SIZE);
  const effectiveHidden = forceExpand
    ? 0
    : Math.min(hiddenCount ?? maxHidden, maxHidden);
  const visibleRows = useMemo(
    () => (effectiveHidden > 0 ? rows.slice(effectiveHidden) : rows),
    [rows, effectiveHidden],
  );

  // The list grows at the top, so it is scrolled by as much: the message being
  // read stays where it is.
  const showEarlier = useCallback(() => {
    const el = scrollContainerRef.current;
    const before = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    setHiddenCount((h) => Math.max(0, (h ?? maxHidden) - WINDOW_SIZE));
    requestAnimationFrame(() => {
      const node = scrollContainerRef.current;
      if (node) node.scrollTop = prevTop + (node.scrollHeight - before);
    });
  }, [maxHidden, scrollContainerRef]);

  const pin = useCallback(
    async (m: Message, key: string, scope: MemoryScope) => {
      const content = answerText(m);
      if (!content.trim()) return;
      setPinning(key);
      try {
        await saveMemory({
          content,
          conversationId: conversationId ?? null,
          sourceMsgId: m.id ?? null,
          tags: m.role,
          scope,
          projectRoot: scope === "project" ? (workspaceRoot ?? null) : null,
        });
        setPinned((s) => new Set([...s, key]));
      } catch (err) {
        logDiag({
          level: "warn",
          source: "message-list",
          message: "pin-message: saveMemory failed",
          detail: err,
        });
      } finally {
        setPinning(null);
      }
    },
    [conversationId, workspaceRoot],
  );

  const canPinProject = !!workspaceRoot;
  const canPinConversation = conversationId != null;
  const canForkBase = conversationId != null && !!onFork;

  // An index into `rows`: tool messages have no row of their own.
  let lastUserIdx = rows.length - 1;
  while (lastUserIdx >= 0 && rows[lastUserIdx].msg.role !== "user")
    lastUserIdx--;

  return (
    <>
      {effectiveHidden > 0 && (
        <button
          type="button"
          className="show-earlier-btn"
          data-testid="show-earlier"
          onClick={showEarlier}
        >
          Show earlier messages ({effectiveHidden})
        </button>
      )}
      {visibleRows.map(({ msg: m, key: k, divider }, sliceIdx) => {
        const idx = effectiveHidden + sliceIdx;
        return (
          <div key={k}>
            <MessageRow
              msg={m}
              divider={divider}
              isLast={idx === rows.length - 1}
              isLastUser={idx === lastUserIdx}
              isPinned={pinned.has(k)}
              isPinning={pinning === k}
              onPin={pin}
              rowKey={k}
              canPinProject={canPinProject}
              canPinConversation={canPinConversation}
              onRegenerate={onRegenerate}
              onEditUser={onEditUser}
              canFork={canForkBase && m.id != null}
              onFork={onFork}
            />
          </div>
        );
      })}
    </>
  );
});
