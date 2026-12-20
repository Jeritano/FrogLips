/* ── What a manual run still needs from the user ─────────────────────────────
 *
 * Asked once, before any model or card starts. A folder that is not available
 * stops here, so no approval is ever recorded for it.
 */

import type { WorkflowCard } from "../../types";
import type { loadAllPresets } from "../agent-presets";
import { workspaceUnavailableReason } from "../run-lease";
import type { WorkspaceStatus } from "../tauri-api";
import { readsAndReachesWeb, sendsWebRequests } from "./capabilities";
import {
  approveForWorkspace,
  cardsNeedingWorkspace,
  FlowBlockedError,
} from "./review";

export interface RunQuestions {
  /** Cards that act without asking and are not approved for this folder. */
  folder: WorkflowCard[];
  /** Cards with web tools whose site choice is not made yet. `local` = it can
   *  also see data from this Mac. */
  web: { card: WorkflowCard; local: boolean }[];
  /** The folder the answers are recorded for. */
  root: string | null;
}

/** Throws when the folder is not available. `cards` are in run order. */
export function questionsBeforeRun(
  cards: readonly WorkflowCard[],
  status: WorkspaceStatus,
  presets: ReturnType<typeof loadAllPresets>,
): RunQuestions {
  const unavailable = workspaceUnavailableReason(status);
  if (unavailable) throw new FlowBlockedError("workspace", unavailable);
  return {
    folder: cardsNeedingWorkspace(cards, status.workspace_root),
    web: cards.flatMap((c, i) =>
      c.egressAck === undefined && sendsWebRequests(c, presets)
        ? [{ card: c, local: readsAndReachesWeb(c, presets, cards.slice(0, i)) }]
        : [],
    ),
    root: status.workspace_root,
  };
}

/** Record the user's answers on the cards they were asked about. */
export function applyRunAnswers(
  cards: readonly WorkflowCard[],
  q: RunQuestions,
  anySite: boolean,
): WorkflowCard[] {
  const folder = new Set(q.folder.map((c) => c.id));
  const web = new Set(q.web.map((w) => w.card.id));
  return cards.map((c) => {
    let next = c;
    if (folder.has(c.id)) next = approveForWorkspace(next, q.root);
    if (web.has(c.id)) next = { ...next, egressAck: anySite };
    return next;
  });
}
