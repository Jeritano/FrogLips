import { useCallback, useMemo, useState } from "react";
import { BUILTIN_PRESETS } from "../../../lib/agent-presets";
import { generateAgentName } from "../../../lib/agent-name";
import { cardsBefore } from "../../../lib/workflow/review";
import { useEvent } from "../../../hooks/useEvent";
import type { WorkflowCard } from "../../../types";
import type { FormOrigin } from "../CardForm";
import type { OpenFlow } from "./useOpenFlow";

let cardSeq = 0;
function newCardId() {
  return `card-${Date.now().toString(36)}-${(cardSeq++).toString(36)}`;
}

// A blank card with a freshly generated codename.
function freshCard(x = 0, y = 0): WorkflowCard {
  return {
    id: newCardId(),
    name: generateAgentName(),
    preset: BUILTIN_PRESETS[0].id,
    prompt: "",
    tools: [],
    schedule: null,
    backend: null,
    model: null,
    placed: true,
    unattended: false,
    x,
    y,
  };
}

// Convert a DOMRect (viewport coords) into the form's fly-origin shape.
function rectOrigin(r: DOMRect): FormOrigin {
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** The card open in the centered form, and what the form and the canvas do to
 *  the cards of the flow. */
export function useCardForm({
  cards,
  edges,
  setCards,
  setEdges,
}: Pick<OpenFlow, "cards" | "edges" | "setCards" | "setEdges">) {
  const [card, setCard] = useState<WorkflowCard | null>(null);
  // True for a card that is not on the canvas yet.
  const [isNew, setIsNew] = useState(false);
  const [origin, setOrigin] = useState<FormOrigin | null>(null);

  /** Cards that run before the one being edited. */
  const upstream = useMemo(
    () => (card ? cardsBefore({ cards, edges }, card.id) : []),
    [card, cards, edges],
  );

  // Clicking the deck's top card: open the form on a fresh draft. `position`
  // comes from the canvas, so saving lands the node where the user can see it.
  const createFromDeck = useCallback(
    (from: DOMRect, position: { x: number; y: number }) => {
      setCard(freshCard(position.x, position.y));
      setIsNew(true);
      setOrigin(rectOrigin(from));
    },
    [],
  );

  // Clicking a placed node: open the form to edit it. The canvas nodes and run
  // rows skip renders when only a handler changed, so this one keeps one
  // identity and reads the latest cards when called.
  const editCard = useEvent((id: string, from: DOMRect) => {
    const found = cards.find((c) => c.id === id);
    if (!found) return;
    setCard(found);
    setIsNew(false);
    setOrigin(rectOrigin(from));
  });

  const deleteCard = useCallback(
    (id: string) => {
      setCards((c) => c.filter((x) => x.id !== id));
      setEdges((e) => e.filter((x) => x.from !== id && x.to !== id));
      // Its open form would have nothing left to save into.
      setCard((open) => (open?.id === id ? null : open));
    },
    [setCards, setEdges],
  );

  function close() {
    setCard(null);
    setIsNew(false);
    setOrigin(null);
  }

  // A new card lands on the canvas, visible and connectable; an edited card
  // changes in place.
  function save(saved: WorkflowCard) {
    if (isNew) {
      setCards((c) => [...c, { ...saved, placed: true }]);
    } else {
      setCards((c) => c.map((x) => (x.id === saved.id ? saved : x)));
    }
    close();
  }

  return {
    card,
    isNew,
    origin,
    upstream,
    createFromDeck,
    editCard,
    deleteCard,
    save,
    close,
  };
}
