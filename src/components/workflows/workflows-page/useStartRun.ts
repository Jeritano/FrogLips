import { useCallback, useRef } from "react";
import { api } from "../../../lib/tauri-api";
import { loadAllPresets } from "../../../lib/agent-presets";
import { useEvent } from "../../../hooks/useEvent";
import { preloadCardModels } from "../../../lib/workflow/model-preload";
import {
  assertCardsReviewed,
  cardsForRun,
  type RunScope,
} from "../../../lib/workflow/review";
import {
  applyRunAnswers,
  cardsForThisRun,
  nothingToAsk,
  questionsBeforeRun,
} from "../../../lib/workflow/pre-run";
import { useWorkflowRunControl } from "../../../lib/workflow/run-context";
import type { ServerStatus, Workflow, WorkflowGraph } from "../../../types";
import type { PreRunCheck } from "../PreRunDialog";
import { loadedModelOptions, missingModelMessage } from "./run-model";
import type { OpenFlow } from "./useOpenFlow";

/**
 * Starting runs of the open flow: all of it, one card, or from a card on.
 * `ask` shows the questions a run still needs answered (null closes them),
 * `setErr` why it did not start. Both must keep one identity.
 */
export function useStartRun({
  flow: { selected, cards, edges, setCards },
  chainOk,
  status,
  ask,
  setErr,
}: {
  flow: Pick<OpenFlow, "selected" | "cards" | "edges" | "setCards">;
  chainOk: boolean;
  status: ServerStatus | null;
  ask: (check: PreRunCheck | null) => void;
  setErr: (message: string | null) => void;
}) {
  const run = useWorkflowRunControl();
  // The latest backend status, for code that outlives the render it started in.
  const getStatus = useEvent(() => status);
  /** What the user typed for the last run of each flow, offered again. */
  const lastRequestRef = useRef(new Map<Workflow["id"], string>());

  const launch = useCallback(
    (graph: WorkflowGraph, scope: RunScope) => {
      if (!selected) return;
      // Only the cards that will run need a model.
      const scoped = cardsForRun(graph, scope);
      const missing = missingModelMessage(scoped, status);
      if (missing) {
        setErr(missing);
        return;
      }
      // Provider owns the gating + AbortController. `start()` returns
      // false synchronously when a run is already in flight, so two
      // near-simultaneous entry points can't both spawn.
      const accepted = run.start({
        workflowId: selected.id,
        graph,
        opts: { ...loadedModelOptions(status), ...scope },
        // Native + MLX cold-starts can be 10-30s; cloud paths no-op.
        preflight: (signal) => preloadCardModels(scoped, { getStatus, signal }),
      });
      if (!accepted) setErr("A run is already in progress.");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `run.start` is memoized in the provider; the `run` aggregate is not.
    [selected, status, run.start, getStatus, setErr],
  );

  /**
   * The one way this page starts a run. Review comes first, then the folder the
   * cards were approved for; only then does the provider load a model.
   */
  const startRun = useCallback(
    async (scope: RunScope) => {
      setErr(null);
      const graph: WorkflowGraph = { cards, edges };
      try {
        const scoped = cardsForRun(graph, scope);
        assertCardsReviewed(scoped);
        // A folder that is not there stops here, before anything is asked.
        const questions = questionsBeforeRun(
          scoped,
          await api.agentWorkspaceStatus(),
          loadAllPresets(),
        );
        if (nothingToAsk(questions)) {
          launch(graph, scope);
          return;
        }
        ask({
          ...questions,
          lastRequest: selected ? lastRequestRef.current.get(selected.id) : "",
          approve: (anySite, request) => {
            ask(null);
            if (selected) lastRequestRef.current.set(selected.id, request);
            const answered = applyRunAnswers(cards, questions, anySite);
            setCards(answered);
            // Asked about the cards in scope; a run never leaves that scope.
            launch(
              { cards: cardsForThisRun(answered, questions, request), edges },
              scope,
            );
          },
        });
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [cards, edges, launch, selected, setCards, ask, setErr],
  );

  function runAll() {
    if (!selected || !chainOk) {
      setErr("Fix the chain warning before running.");
      return;
    }
    void startRun({});
  }

  // The two below keep one identity, so the canvas nodes and the run panel are
  // not drawn again for a new handler.
  const runCard = useEvent(
    (id: string) => void startRun({ startCardId: id, onlyStartCard: true }),
  );

  // Run again from the card that broke, without repeating the work before it.
  const runFromCard = useEvent((id: string) => {
    if (!chainOk) {
      setErr("Fix the chain warning before running.");
      return;
    }
    void startRun({ startCardId: id });
  });

  return { runAll, runCard, runFromCard };
}
