/* ── What a manual run still needs from the user ─────────────────────────────
 *
 * Asked once, before any model or card starts. A folder that is not available
 * stops here, so no approval is ever recorded for it.
 */

import type { WorkflowCard } from "../../types";
import type { loadAllPresets } from "../agent-presets";
import { workspaceUnavailableReason } from "../run-lease";
import type { WorkspaceStatus } from "../tauri-api";
import {
  anySiteProblem,
  readsAndReachesWeb,
  sendsWebRequests,
} from "./capabilities";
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
  /** Cards whose shell commands or MCP tools run without asking and may not
   *  reach any site yet; the run cannot be approved until they may. */
  direct: WorkflowCard[];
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
  const direct = cards.filter((c) => anySiteProblem(c, presets) != null);
  return {
    folder: cardsNeedingWorkspace(cards, status.workspace_root),
    web: cards.flatMap((c, i) =>
      c.egressAck === undefined &&
      sendsWebRequests(c, presets) &&
      !direct.includes(c)
        ? [{ card: c, local: readsAndReachesWeb(c, presets, cards.slice(0, i)) }]
        : [],
    ),
    direct,
    root: status.workspace_root,
  };
}

/** True when nothing needs asking before the run starts. */
export function nothingToAsk(q: RunQuestions): boolean {
  return q.folder.length === 0 && q.web.length === 0 && q.direct.length === 0;
}

/**
 * Record the user's answers on the cards they were asked about. `anySite` is
 * the choice for `web`; approving the run allows the `direct` cards.
 */
export function applyRunAnswers(
  cards: readonly WorkflowCard[],
  q: RunQuestions,
  anySite: boolean,
): WorkflowCard[] {
  const folder = new Set(q.folder.map((c) => c.id));
  const web = new Set(q.web.map((w) => w.card.id));
  const allowed = new Set(q.direct.map((c) => c.id));
  return cards.map((c) => {
    let next = c;
    if (folder.has(c.id)) next = approveForWorkspace(next, q.root);
    if (web.has(c.id)) next = { ...next, egressAck: anySite };
    if (allowed.has(c.id)) next = { ...next, egressAck: true };
    return next;
  });
}
