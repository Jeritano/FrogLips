import { useMemo } from "react";
import { validateGraph } from "../../../lib/workflow";
import type { WorkflowCard, WorkflowEdge } from "../../../types";

/** Whether the cards on the canvas form one chain, and what to say if not. */
export function useChainCheck(cards: WorkflowCard[], edges: WorkflowEdge[]) {
  // Only which cards exist and how they are wired affects the result, so the
  // check is keyed on that. Dragging a card makes new `cards` on every frame
  // but leaves this text unchanged.
  const graphSignature = useMemo(
    () =>
      cards.map((c) => c.id).join(",") +
      "|" +
      edges.map((e) => `${e.from}>${e.to}`).join(","),
    [cards, edges],
  );
  const validation = useMemo(
    () => validateGraph({ cards, edges }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the wiring, not on the cards/edges identities, so moving a card does not resolve the chain again. `.order`, which holds the cards themselves, is not used here.
    [graphSignature],
  );
  // No message while the user is still building: a lone card or several
  // not-yet-connected cards are not a mistake. They cannot run either way.
  const warning = useMemo(() => {
    if (validation.ok) return null;
    if (edges.length === 0) return null;
    return validation.error;
  }, [validation, edges]);

  const placedCardCount = useMemo(
    () => cards.filter((c) => c.placed !== false).length,
    [cards],
  );

  return {
    /** The wiring is fine. Also true for a canvas without cards. */
    ok: validation.ok,
    warning,
    canRun: placedCardCount > 0 && validation.ok,
  };
}
