/* ── Flow start gate ─────────────────────────────────────────────────────────
 *
 * The one place that decides whether the cards of a run may start. Every entry
 * point (Run, run one card, run from here, Test, schedule) and the runner itself
 * call these, so no path can start a model or a card the user has not approved.
 * Kept free of heavy imports: the app shell loads it at boot.
 */

import type { WorkflowCard, WorkflowGraph } from "../../types";
import { api, type WorkspaceStatus } from "../tauri-api";
import { workspaceUnavailableReason } from "../run-lease";
import { resolveLinearOrder } from "./graph";

/** A flow that was refused before anything ran. `message` is shown to the user. */
export class FlowBlockedError extends Error {
  readonly reason: "needs_review" | "workspace" | "not_confirmed" | "egress";
  constructor(reason: FlowBlockedError["reason"], message: string) {
    super(message);
    this.name = "FlowBlockedError";
    this.reason = reason;
  }
}

/** Which part of a flow to run. Neither set = all of it. */
export interface RunScope {
  /** Run this card and everything after it. */
  startCardId?: string | null;
  /** Run `startCardId` alone. Works on a flow that is still being wired up. */
  onlyStartCard?: boolean;
}

/** The cards a run with this scope would execute, in chain order. */
export function cardsForRun(
  graph: WorkflowGraph,
  scope: RunScope = {},
  order?: WorkflowCard[],
): WorkflowCard[] {
  const { startCardId, onlyStartCard } = scope;
  const chain =
    order ?? (onlyStartCard ? graph.cards : resolveLinearOrder(graph));
  if (!startCardId) return chain;
  const idx = chain.findIndex((c) => c.id === startCardId);
  if (idx < 0) {
    throw new Error(
      `Start card "${startCardId}" is not in the workflow graph.`,
    );
  }
  return onlyStartCard ? [chain[idx]] : chain.slice(idx);
}

/** Cards that come before `cardId`, nearest first. */
export function cardsBefore(
  graph: WorkflowGraph,
  cardId: string,
): WorkflowCard[] {
  const byId = new Map(graph.cards.map((c) => [c.id, c]));
  const seen = new Set([cardId]);
  const found: WorkflowCard[] = [];
  let frontier = [cardId];
  while (frontier.length > 0) {
    const prev = graph.edges
      .filter((e) => frontier.includes(e.to) && !seen.has(e.from))
      .map((e) => e.from);
    frontier = [...new Set(prev)];
    for (const id of frontier) {
      seen.add(id);
      const card = byId.get(id);
      if (card) found.push(card);
    }
  }
  return found;
}

/** Throw unless the user has reviewed and Armed every card. */
export function assertCardsReviewed(cards: readonly WorkflowCard[]): void {
  const unreviewed = cards.filter((c) => c.needsReview === true);
  if (unreviewed.length === 0) return;
  const names = unreviewed.map((c) => `"${c.name}"`).join(", ");
  throw new FlowBlockedError(
    "needs_review",
    `Card ${names} needs review — open it in the editor and Arm it before running.`,
  );
}

/** True when the card acts without asking, so its folder must be approved. */
export function needsWorkspaceApproval(card: WorkflowCard): boolean {
  return card.unattended === true || !!card.schedule;
}

/** The value stored in `armedWorkspace` for a live workspace root. */
export function workspaceKey(root: string | null | undefined): string {
  return root ?? "";
}

export function workspaceLabel(root: string | null | undefined): string {
  return root ? root : "your home folder (no workspace chosen)";
}

/** The folder line for a live status; an unavailable folder is never "home". */
export function workspaceStatusLabel(status: WorkspaceStatus): string {
  return status.unavailable
    ? `${status.unavailable} (not available)`
    : workspaceLabel(status.workspace_root);
}

/** Record that the user approved `card` for the workspace now in force. */
export function approveForWorkspace(
  card: WorkflowCard,
  root: string | null | undefined,
): WorkflowCard {
  return { ...card, armedWorkspace: workspaceKey(root) };
}

/** Cards whose approval does not cover `root`: approved elsewhere, or never. */
export function cardsNeedingWorkspace(
  cards: readonly WorkflowCard[],
  root: string | null | undefined,
): WorkflowCard[] {
  const live = workspaceKey(root);
  return cards.filter(
    (c) => needsWorkspaceApproval(c) && (c.armedWorkspace ?? null) !== live,
  );
}

/**
 * Throw unless the workspace is usable and is the one the cards were approved
 * for. A card approved for another folder never runs here. A card with no
 * recorded folder may run by hand, but not on a schedule. The first card of a
 * scheduled run always needs an approval.
 */
export function assertWorkspaceApproved(
  cards: readonly WorkflowCard[],
  status: WorkspaceStatus,
  opts: { scheduled: boolean },
): void {
  const unavailable = workspaceUnavailableReason(status);
  if (unavailable) throw new FlowBlockedError("workspace", unavailable);
  const live = workspaceKey(status.workspace_root);
  const card = cards.find((c, i) => {
    const approvedFor = c.armedWorkspace ?? null;
    if (approvedFor === live) return false;
    return opts.scheduled
      ? i === 0 || needsWorkspaceApproval(c)
      : needsWorkspaceApproval(c) && approvedFor != null;
  });
  if (!card) return;
  const here = workspaceLabel(status.workspace_root);
  throw new FlowBlockedError(
    "workspace",
    card.armedWorkspace == null
      ? `Card "${card.name}" has not been approved for a folder yet. The current workspace is ${here}. Run the flow once by hand, or open the card and approve it for this folder.`
      : `Card "${card.name}" was approved for ${workspaceLabel(card.armedWorkspace)}, but the current workspace is ${here}. Switch back, or open the card and approve it for this folder.`,
  );
}

/**
 * Everything that must hold before a run may start anything, a model server
 * included. The runner repeats the same checks while it holds the workspace.
 */
export async function assertMayStart(
  cards: readonly WorkflowCard[],
  opts: { scheduled: boolean },
): Promise<void> {
  assertCardsReviewed(cards);
  // Loaded on demand: the tool catalogue is too heavy for the app shell.
  const [{ assertAnySiteAllowed }, { loadAllPresets }] = await Promise.all([
    import("./capabilities"),
    import("../agent-presets"),
  ]);
  assertAnySiteAllowed(cards, loadAllPresets());
  assertWorkspaceApproved(cards, await api.agentWorkspaceStatus(), opts);
}
