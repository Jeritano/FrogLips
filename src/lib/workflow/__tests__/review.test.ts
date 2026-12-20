import { describe, expect, it } from "vitest";
import type { WorkflowCard } from "../../../types";
import {
  assertCardsReviewed,
  assertWorkspaceApproved,
  cardsBefore,
  cardsForRun,
  FlowBlockedError,
} from "../review";

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: id.toUpperCase(),
    preset: "general",
    prompt: "p",
    tools: [],
    schedule: null,
    backend: null,
    x: 0,
    y: 0,
    ...over,
  };
}

const graph = {
  cards: [card("a"), card("b"), card("c")],
  edges: [
    { from: "a", to: "b" },
    { from: "b", to: "c" },
  ],
};
const here = { workspace_root: "/proj", unavailable: null };

describe("which cards a run covers", () => {
  it("whole flow, from a card, or one card alone", () => {
    expect(cardsForRun(graph).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(cardsForRun(graph, { startCardId: "b" }).map((c) => c.id)).toEqual([
      "b",
      "c",
    ]);
    expect(
      cardsForRun(graph, { startCardId: "b", onlyStartCard: true }).map(
        (c) => c.id,
      ),
    ).toEqual(["b"]);
  });

  it("an unknown start card is an error, not a run from the top", () => {
    expect(() => cardsForRun(graph, { startCardId: "zz" })).toThrow();
  });

  it("finds the cards before one, nearest first", () => {
    expect(cardsBefore(graph, "c").map((c) => c.id)).toEqual(["b", "a"]);
    expect(cardsBefore(graph, "a")).toEqual([]);
  });
});

describe("review gate", () => {
  it("names every card that still needs review", () => {
    expect(() =>
      assertCardsReviewed([card("a", { needsReview: true }), card("b")]),
    ).toThrow(/"A" needs review/);
    expect(() => assertCardsReviewed([card("a")])).not.toThrow();
  });
});

describe("approved folder", () => {
  const auto = (armedWorkspace: string | null) =>
    card("a", { unattended: true, armedWorkspace });

  it("accepts a card approved for the folder in force", () => {
    expect(() =>
      assertWorkspaceApproved([auto("/proj")], here, { scheduled: true }),
    ).not.toThrow();
    expect(() =>
      assertWorkspaceApproved(
        [auto("")],
        { workspace_root: null, unavailable: null },
        { scheduled: true },
      ),
    ).not.toThrow();
  });

  it("refuses another folder on every kind of run", () => {
    for (const scheduled of [true, false]) {
      expect(() =>
        assertWorkspaceApproved([auto("/other")], here, { scheduled }),
      ).toThrow(FlowBlockedError);
    }
  });

  it("refuses an unrecorded folder only on a schedule", () => {
    expect(() =>
      assertWorkspaceApproved([auto(null)], here, { scheduled: false }),
    ).not.toThrow();
    expect(() =>
      assertWorkspaceApproved([auto(null)], here, { scheduled: true }),
    ).toThrow(/not been approved/);
    // The first card of a scheduled run needs it even when it asks first.
    expect(() =>
      assertWorkspaceApproved([card("a")], here, { scheduled: true }),
    ).toThrow();
  });

  it("refuses everything while the chosen folder is unavailable", () => {
    expect(() =>
      assertWorkspaceApproved(
        [card("a")],
        { workspace_root: null, unavailable: "/Volumes/X" },
        { scheduled: false },
      ),
    ).toThrow(/\/Volumes\/X/);
  });
});
