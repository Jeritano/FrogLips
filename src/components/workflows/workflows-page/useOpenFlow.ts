import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/tauri-api";
import { logDiag } from "../../../lib/diagnostics";
import {
  serializeWorkflowGraph,
  type Workflow,
  type WorkflowCard,
  type WorkflowEdge,
  type WorkflowGraph,
} from "../../../types";

export type OpenFlow = ReturnType<typeof useOpenFlow>;

/**
 * The flow open in the editor. Changes to its name, cards and connections are
 * saved 600 ms after the last one, and at once when the flow or the page is
 * left. Both callbacks must keep one identity.
 */
export function useOpenFlow({
  onSaved,
  onSaveError,
}: {
  onSaved: (id: number, name: string, graph: WorkflowGraph) => void;
  onSaveError: (message: string) => void;
}) {
  const [selected, setSelected] = useState<Workflow | null>(null);
  const [cards, setCards] = useState<WorkflowCard[]>([]);
  const [edges, setEdges] = useState<WorkflowEdge[]>([]);
  // What the name field shows, kept apart from `selected.name` so a save that
  // lands while the user types does not replace what they typed.
  const [name, setName] = useState<string>("");

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest unsaved graph/name, kept in a ref so unmount/navigate-away can
  // flush a pending debounced save without re-subscribing the effect.
  const pendingSave = useRef<{
    id: number;
    name: string;
    graph: WorkflowGraph;
    snapshot: string;
  } | null>(null);
  // The open flow as it is stored, or as the save on its way will store it.
  const savedSnapshotRef = useRef<string>("");

  const flushSave = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const p = pendingSave.current;
    if (!p) return;
    pendingSave.current = null;
    savedSnapshotRef.current = p.snapshot;
    api
      .workflowSave(p.id, p.name, serializeWorkflowGraph(p.graph))
      .then(() => {
        // Only the stored copy is updated: what the user typed after this save
        // was queued stays in the name field.
        setSelected((s) =>
          s && s.id === p.id
            ? { ...s, name: p.name, graph: p.graph, updated_at: Date.now() }
            : s,
        );
        onSaved(p.id, p.name, p.graph);
      })
      .catch((e) => {
        // Not stored after all: the next change saves it again.
        if (savedSnapshotRef.current === p.snapshot)
          savedSnapshotRef.current = "";
        onSaveError(`This flow could not be saved: ${e}`);
        logDiag({
          level: "warn",
          source: "workflows",
          message: "workflowSave failed",
          detail: e,
        });
      });
  }, [onSaved, onSaveError]);

  // Only what differs from the stored flow is saved, so a render without an
  // edit never writes over a change made elsewhere, and undoing an edit that
  // was already saved is saved too.
  const loadedWorkflowIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!selected) {
      savedSnapshotRef.current = "";
      loadedWorkflowIdRef.current = null;
      return;
    }
    // Another flow was opened: what it holds now is what is stored. Comparing
    // it with the previous flow would save it without an edit.
    if (loadedWorkflowIdRef.current !== selected.id) {
      savedSnapshotRef.current = JSON.stringify({ name, cards, edges });
      loadedWorkflowIdRef.current = selected.id;
      // Reset any stale pending entry queued under the previous workflow.
      pendingSave.current = null;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      return;
    }
    const currentSnapshot = JSON.stringify({ name, cards, edges });
    if (savedSnapshotRef.current === currentSnapshot) {
      // Also drops a save that was still waiting when its edit was undone.
      pendingSave.current = null;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      return;
    }
    pendingSave.current = {
      id: selected.id,
      // A flow cannot be stored without a name; an emptied field keeps the old.
      name: name.trim() ? name : selected.name,
      graph: { cards, edges },
      snapshot: currentSnapshot,
    };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, 600);
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
    };
  }, [cards, edges, selected, name, flushSave]);

  // Leaving the page saves what is still waiting. The cleanup above only stops
  // its timer.
  useEffect(() => () => flushSave(), [flushSave]);

  function open(w: Workflow) {
    setSelected(w);
    setName(w.name);
    setCards(w.graph.cards);
    setEdges(w.graph.edges);
  }

  function close() {
    flushSave();
    setSelected(null);
  }

  return {
    selected,
    name,
    cards,
    edges,
    setName,
    setCards,
    setEdges,
    open,
    close,
  };
}
