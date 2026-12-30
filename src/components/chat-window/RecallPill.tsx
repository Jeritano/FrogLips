import {
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ChevronDown, ChevronRight, Zap } from "lucide-react";
import { demoteMemory } from "../../lib/memory-client";
import { api } from "../../lib/tauri-api";
import type { Memory } from "../../types";
import { RecallList } from "../RecallList";

/**
 * "Recalled 3 memories for this turn". Opened, it lists them, and each can be
 * moved down one scope (global → project → conversation) or deleted. Either
 * way it leaves this list, so the correction is seen to land.
 */
export function RecallPill({
  conversationId,
  recalled,
  setRecalled,
  setErr,
  onMemoriesChanged,
}: {
  conversationId: number | undefined;
  recalled: Memory[];
  setRecalled: Dispatch<SetStateAction<Memory[]>>;
  setErr: (message: string) => void;
  onMemoriesChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  /** The memory being changed: its buttons are off meanwhile. */
  const [busyId, setBusyId] = useState<number | null>(null);

  // Folded again in another chat.
  useEffect(() => setOpen(false), [conversationId]);

  const demote = useCallback(
    async (m: Memory) => {
      setBusyId(m.id);
      try {
        await demoteMemory(m.id);
        setRecalled((prev) => prev.filter((r) => r.id !== m.id));
        onMemoriesChanged?.();
      } catch (e) {
        setErr(`Demote failed: ${e}`);
      } finally {
        setBusyId(null);
      }
    },
    [onMemoriesChanged],
  );
  const remove = useCallback(
    async (m: Memory) => {
      setBusyId(m.id);
      try {
        await api.deleteMemory(m.id);
        setRecalled((prev) => prev.filter((r) => r.id !== m.id));
        onMemoriesChanged?.();
      } catch (e) {
        setErr(`Delete failed: ${e}`);
      } finally {
        setBusyId(null);
      }
    },
    [onMemoriesChanged],
  );

  if (recalled.length === 0) return null;
  return (
    <div className="recall-pill-wrap" data-testid="recall-pill-wrap">
      <button
        type="button"
        className="recall-pill recall-pill-toggle"
        aria-expanded={open}
        data-testid="recall-pill-toggle"
        onClick={() => setOpen((o) => !o)}
        title="Show the memories recalled for this turn"
      >
        <span className="recall-icon">
          <Zap size={16} />
        </span>
        Recalled {recalled.length} memor
        {recalled.length === 1 ? "y" : "ies"} for this turn
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && (
        <RecallList
          memories={recalled}
          busyId={busyId}
          onDemote={(m) => void demote(m)}
          onDelete={(m) => void remove(m)}
        />
      )}
    </div>
  );
}
