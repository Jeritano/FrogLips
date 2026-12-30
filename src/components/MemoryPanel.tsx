import { useEffect, useMemo, useState } from "react";
import { Star } from "lucide-react";
import { getMemoryMode, setMemoryMode } from "../lib/memory-client";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import type { MemoryMode } from "../types";
import { ErrorBar } from "./ErrorBar";
import { EmptyList } from "./memory-panel/EmptyList";
import { MemoryRow } from "./memory-panel/MemoryRow";
import { ModeSelect } from "./memory-panel/ModeSelect";
import { NewMemoryRow } from "./memory-panel/NewMemoryRow";
import { ScopeChips } from "./memory-panel/ScopeChips";
import type { ScopeFilter } from "./memory-panel/scopes";
import { useMemories } from "./memory-panel/useMemories";
import { useNewMemory } from "./memory-panel/useNewMemory";

interface Props {
  refreshToken?: number;
  /** Current workspace root, used to bind newly-created project memories. */
  workspaceRoot?: string | null;
  /** Current conversation id, used to bind newly-created conversation memories. */
  conversationId?: number | null;
  /** Start unfolded, as in a window of its own. */
  startOpen?: boolean;
}

/** What Froglips remembers: the saved memories, the ones that wait for approval,
 *  and saving one by hand. Folded, it shows only how many there are. */
export function MemoryPanel({
  refreshToken,
  workspaceRoot,
  conversationId,
  startOpen = false,
}: Props) {
  const [open, setOpen] = useState(startOpen);
  const [mode, setMode] = useState<MemoryMode>(getMemoryMode());
  const [tab, setTab] = useState<"active" | "pending">("active");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [err, setErr] = useState<string | null>(null);
  // Tauri 2 webview disables window.confirm — use an inline two-click pattern
  // for memory deletion so the destructive flow can't short-circuit silently.
  const deleteConfirm = useTwoClickConfirm();
  const context = { workspaceRoot, conversationId };
  const memories = useMemories(context, setErr);
  const { active, pending, refresh } = memories;
  const newMemory = useNewMemory(context, refresh, setErr);

  // Refresh on open AND on every refreshToken bump — even while collapsed —
  // so the count badge (active.length / pending.length) stays accurate after
  // onMemoriesChanged fires without the panel needing to be opened first.
  useEffect(() => {
    refresh();
  }, [open, refreshToken, refresh]);

  function changeMode(m: MemoryMode) {
    setMode(m);
    setMemoryMode(m);
  }

  // Apply scope chip filter on top of the active/inbox tab selection.
  const baseList = tab === "active" ? active : pending;
  const list = useMemo(
    () =>
      scopeFilter === "all"
        ? baseList
        : baseList.filter((m) => m.scope === scopeFilter),
    [baseList, scopeFilter],
  );

  return (
    <div className={`memory-panel ${open ? "open" : ""}`}>
      <button
        data-testid="memories-toggle"
        className="memory-toggle"
        onClick={() => setOpen(!open)}
      >
        <Star size={13} fill="currentColor" aria-hidden="true" />
        Memories
        <span className="memory-count">
          {active.length}
          {pending.length > 0 && ` · ${pending.length}!`}
        </span>
        <span className={`memory-chevron ${open ? "open" : ""}`}>▸</span>
      </button>

      {open && (
        <div className="memory-body" data-testid="memory-body">
          <ModeSelect mode={mode} onChange={changeMode} />

          <div className="memory-tabs">
            <button
              className={`memory-tab ${tab === "active" ? "active" : ""}`}
              onClick={() => setTab("active")}
            >
              Active <span className="memory-tab-count">{active.length}</span>
            </button>
            <button
              className={`memory-tab ${tab === "pending" ? "active" : ""}`}
              onClick={() => setTab("pending")}
            >
              Inbox <span className="memory-tab-count">{pending.length}</span>
            </button>
          </div>

          <ScopeChips filter={scopeFilter} onPick={setScopeFilter} />
          <NewMemoryRow draft={newMemory} {...context} />

          {err && <ErrorBar message={err} onDismiss={() => setErr(null)} />}

          <div className="memory-list">
            {list.length === 0 && (
              <EmptyList
                waiting={tab === "pending"}
                filtered={scopeFilter !== "all"}
              />
            )}
            {list.map((m) => (
              <MemoryRow
                key={m.id}
                memory={m}
                waiting={tab === "pending"}
                memories={memories}
                deleteConfirm={deleteConfirm}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
