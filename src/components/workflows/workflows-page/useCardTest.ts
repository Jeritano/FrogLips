import { useCallback } from "react";
import { api } from "../../../lib/tauri-api";
import { loadAllPresets } from "../../../lib/agent-presets";
import { useEvent } from "../../../hooks/useEvent";
import { preloadCardModels } from "../../../lib/workflow/model-preload";
import {
  assertCardsReviewed,
  assertMayStart,
} from "../../../lib/workflow/review";
import {
  applyRunAnswers,
  cardsForThisRun,
  nothingToAsk,
  questionsBeforeRun,
} from "../../../lib/workflow/pre-run";
import { useWorkflowRunControl } from "../../../lib/workflow/run-context";
import type { ServerStatus, WorkflowCard, WorkflowEdge } from "../../../types";
import type { PreRunCheck } from "../PreRunDialog";
import { loadedModelOptions } from "./run-model";

/**
 * "Test this card" in the card form. Runs one card on a sample input the user
 * typed, with no chain and no history record, streams its output through
 * `onDelta` and resolves with the final text. Errors throw so the form can show
 * them. The test does not go through the run provider: the form owns its output
 * area. It is refused while a real run is going, so the two never compete for
 * the backend. `ask` must keep one identity.
 */
export function useCardTest({
  cards,
  edges,
  status,
  ask,
}: {
  cards: WorkflowCard[];
  edges: WorkflowEdge[];
  status: ServerStatus | null;
  ask: (check: PreRunCheck | null) => void;
}) {
  const run = useWorkflowRunControl();
  // The latest backend status, for code that outlives the render it started in.
  const getStatus = useEvent(() => status);

  return useCallback(
    async (
      card: WorkflowCard,
      sampleInput: string,
      onDelta: (text: string) => void,
      signal: AbortSignal,
    ): Promise<string> => {
      if (run.runningWorkflowId !== null) {
        throw new Error(
          "A workflow run is in progress — wait for it to finish before testing a card.",
        );
      }
      // A card with no pinned model needs the loaded chat model as a fallback.
      if (!card.model && !(status?.model ?? "")) {
        throw new Error(
          "Load a model first (assign one to this card, or load a default in the chat picker).",
        );
      }
      assertCardsReviewed([card]);
      const questions = {
        ...questionsBeforeRun(
          [card],
          await api.agentWorkspaceStatus(),
          loadAllPresets(),
        ),
        // The sample input stands in for what the user would type.
        request: false,
      };
      const tested = nothingToAsk(questions)
        ? card
        : await new Promise<WorkflowCard>((resolve, reject) =>
            ask({
              ...questions,
              title: "Before this card is tested",
              cancel: () => reject(new Error("Test cancelled.")),
              approve: (anySite) => {
                ask(null);
                const answered = applyRunAnswers([card], questions, anySite);
                resolve(cardsForThisRun(answered, questions, "")[0]);
              },
            }),
          );
      await assertMayStart([tested], { scheduled: false });
      await preloadCardModels([tested], { getStatus, signal });
      if (signal.aborted) throw new Error("Test cancelled.");
      const { runWorkflow } = await import("../../../lib/workflow/runner");
      let finalOutput = "";
      const result = await runWorkflow(
        // The card as edited, in its place in the flow, so a question asked
        // before it in a real run is asked here too.
        {
          cards: [...cards.filter((c) => c.id !== card.id), tested],
          edges,
        },
        {
          onCardOutput: (_id, text) => onDelta(text),
          onCardDone: (_id, r) => {
            if (r.status === "ok") finalOutput = r.output;
          },
        },
        {
          ...loadedModelOptions(status),
          startCardId: card.id,
          onlyStartCard: true,
          // workflowId null → the run is NOT recorded in history (a test is not
          // a real run). initialInput seeds the card as if upstream produced it.
          workflowId: null,
          initialInput: sampleInput,
          signal,
          askToContinue: run.askToContinue,
          askPerson: run.askPerson,
        },
      );
      const errored = result.cards.find((c) => c.status === "error");
      if (errored) {
        throw new Error(errored.error || "Card failed during test.");
      }
      if (signal.aborted) throw new Error("Test cancelled.");
      return finalOutput;
    },
    [status, run, cards, edges, ask, getStatus],
  );
}
