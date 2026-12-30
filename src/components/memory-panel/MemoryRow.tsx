import { Check, X } from "lucide-react";
import type { TwoClickConfirm } from "../../lib/use-two-click-confirm";
import type { Memory } from "../../types";
import { VisibleText } from "../VisibleText";
import { nextDown, nextUp, SCOPE_LABELS, SCOPE_LETTERS } from "./scopes";
import type { useMemories } from "./useMemories";

/** One memory: a waiting one can be approved or rejected, the others moved to
 *  another scope or deleted. */
export function MemoryRow({
  memory: m,
  waiting,
  memories,
  deleteConfirm,
}: {
  memory: Memory;
  waiting: boolean;
  memories: ReturnType<typeof useMemories>;
  deleteConfirm: TwoClickConfirm;
}) {
  const up = nextUp(m.scope);
  const down = nextDown(m.scope);
  const busy = memories.busy === m.id;
  const deleteArmed = deleteConfirm.armed === String(m.id);
  return (
    <div className="memory-item" data-testid={`memory-item-${m.id}`}>
      <span
        className={`memory-scope-badge scope-${m.scope}`}
        data-testid={`scope-badge-${m.id}`}
        title={SCOPE_LABELS[m.scope]}
      >
        {SCOPE_LETTERS[m.scope]}
      </span>
      <div className="memory-item-content">
        <VisibleText text={m.content} />
      </div>
      <div className="memory-item-actions">
        {waiting ? (
          <>
            <button
              className="memory-btn approve"
              disabled={busy}
              onClick={() => memories.approve(m.id)}
              title="Approve"
            >
              <Check size={14} />
            </button>
            <button
              className="memory-btn reject"
              disabled={busy}
              onClick={() => memories.reject(m.id)}
              title="Reject"
            >
              <X size={14} />
            </button>
          </>
        ) : (
          <>
            <button
              className="memory-btn promote"
              disabled={busy || up === null}
              onClick={() => memories.promote(m)}
              title={up ? `Promote → ${SCOPE_LABELS[up]}` : "Already global"}
              aria-label="Promote memory"
            >
              ↑
            </button>
            <button
              className="memory-btn demote"
              disabled={busy || down === null}
              onClick={() => memories.demote(m)}
              title={
                down ? `Demote → ${SCOPE_LABELS[down]}` : "Already conversation"
              }
              aria-label="Demote memory"
            >
              ↓
            </button>
            <button
              className="memory-btn delete"
              disabled={busy}
              onClick={() =>
                deleteConfirm.request(String(m.id), () => {
                  void memories.remove(m.id);
                })
              }
              title={
                deleteArmed ? "Click again to confirm deletion" : "Delete"
              }
              aria-label={
                deleteArmed
                  ? "Click again to confirm deletion"
                  : "Delete memory"
              }
            >
              {deleteArmed ? "Click again to confirm" : <X size={14} />}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
