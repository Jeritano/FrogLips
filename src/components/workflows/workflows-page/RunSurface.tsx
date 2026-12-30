import { useCallback, useMemo, useRef } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { WorkspaceStatus } from "../../../lib/tauri-api";
import { useWorkflowRunCards } from "../../../lib/workflow/run-context";
import type { WorkflowCard, WorkflowEdge } from "../../../types";
import type { CardRunState } from "../AgentCardNode";
import { RunPanel, type CardRunInfo } from "../RunPanel";
import { WorkflowCanvas } from "../WorkflowCanvas";

interface RunSurfaceProps {
  cards: WorkflowCard[];
  edges: WorkflowEdge[];
  onCardsChange: (cards: WorkflowCard[]) => void;
  onEdgesChange: (edges: WorkflowEdge[]) => void;
  onConfigure: (id: string, origin: DOMRect) => void;
  onRunCard: (id: string) => void;
  onDeleteCard: (id: string) => void;
  onCreateFromDeck: (
    origin: DOMRect,
    position: { x: number; y: number },
  ) => void;
  /** Re-run the graph resuming from a card (the "re-run from here" action). */
  onRerunFromCard: (id: string) => void;
  /** Stop the currently-running card (RunPanel per-row Stop). */
  onStopCard: (id: string) => void;
  /** Active agent write-workspace for the RunPanel's "where do files go" chip. */
  workspace?: WorkspaceStatus;
}

/**
 * The canvas and the run panel. This is the only part of the editor that
 * subscribes to the per-card run snapshot, so a streamed token draws just the
 * badges and the panel again, not the page around them. Everything it needs
 * from the page arrives as props with stable identities.
 */
export function RunSurface({
  cards,
  edges,
  onCardsChange,
  onEdgesChange,
  onConfigure,
  onRunCard,
  onDeleteCard,
  onCreateFromDeck,
  onRerunFromCard,
  onStopCard,
  workspace,
}: RunSurfaceProps) {
  const { cardStates: snapshot } = useWorkflowRunCards();

  // Clicking a failed card in the panel frames its node on the canvas: the
  // canvas registers its focuser here. A ref, so that draws nothing again.
  const focusNodeRef = useRef<((id: string) => void) | null>(null);
  const registerFocusNode = useCallback((fn: ((id: string) => void) | null) => {
    focusNodeRef.current = fn;
  }, []);
  const focusNode = useCallback((id: string) => {
    focusNodeRef.current?.(id);
  }, []);

  // Provider's per-card snapshot → the status-only `state` map the canvas
  // badges + node graph consume. Derived (not duplicated) so an in-flight run
  // paints the instant the user returns to the Workflows view.
  //
  // The snapshot gets a fresh object identity on every 16ms streaming flush
  // (its `output` text grows), but the canvas only cares about each card's
  // `state`. A new map each flush would make the memoized WorkflowCanvas
  // rebuild every node 60×/sec for the whole run. So compare the state VALUES
  // against the previous map and return the SAME reference on an output-only
  // flush — the canvas then skips entirely; only the RunPanel (which renders
  // the streaming output) re-renders.
  const prevCardStatesRef = useRef<Record<string, CardRunState>>({});
  const cardStates: Record<string, CardRunState> = useMemo(() => {
    const prev = prevCardStatesRef.current;
    const out: Record<string, CardRunState> = {};
    const ids = Object.keys(snapshot);
    let changed = ids.length !== Object.keys(prev).length;
    for (const id of ids) {
      out[id] = snapshot[id].state;
      if (prev[id] !== out[id]) changed = true;
    }
    if (!changed) return prev;
    prevCardStatesRef.current = out;
    return out;
  }, [snapshot]);

  const runInfo = useMemo<CardRunInfo[]>(
    () =>
      cards
        .filter((c) => c.placed !== false)
        .map((c) => ({
          id: c.id,
          name: c.name,
          state: cardStates[c.id] ?? "idle",
          output: snapshot[c.id]?.output ?? "",
          result: snapshot[c.id]?.result,
          error: snapshot[c.id]?.error,
          // Thread the node type so the RunPanel can surface composite-node
          // sub-steps (critic/cascade/router/consistency/moa/budget).
          nodeType: c.nodeType,
        })),
    [cards, cardStates, snapshot],
  );

  const runningCardId = useMemo(
    () =>
      cards.find((c) => (cardStates[c.id] ?? "idle") === "running")?.id ?? null,
    [cards, cardStates],
  );

  return (
    <>
      <ReactFlowProvider>
        <WorkflowCanvas
          cards={cards}
          edges={edges}
          cardStates={cardStates}
          onCardsChange={onCardsChange}
          onEdgesChange={onEdgesChange}
          onConfigure={onConfigure}
          onRunCard={onRunCard}
          onDeleteCard={onDeleteCard}
          onCreateFromDeck={onCreateFromDeck}
          runningCardId={runningCardId}
          onRegisterFocus={registerFocusNode}
        />
      </ReactFlowProvider>
      <RunPanel
        cards={runInfo}
        runningCardId={runningCardId}
        onFocusNode={focusNode}
        onRerunFromCard={onRerunFromCard}
        onStopCard={onStopCard}
        workspace={workspace}
      />
    </>
  );
}
