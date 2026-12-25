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
  unarmedCapabilities,
} from "./capabilities";
import {
  approveForWorkspace,
  cardsNeedingWorkspace,
  FlowBlockedError,
} from "./review";

export interface RunQuestions {
  /** Cards that need tools they are not set to use without asking. Approving
   *  allows those tools for this run only; nothing is saved on the card. */
  arm: { card: WorkflowCard; tools: string[] }[];
  /** A card's instructions refer to a request the user has not typed yet. */
  request: boolean;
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

/** Instructions written for "the user's question", as the templates' are. */
const WANTS_REQUEST =
  /\buser['’]s\s+(?:feature\s+)?(?:question|goal|request|idea|topic|task)\b|\bthe\s+bug\s+report\b/i;

/** Throws when the folder is not available. `cards` are in run order. */
export function questionsBeforeRun(
  saved: readonly WorkflowCard[],
  status: WorkspaceStatus,
  presets: ReturnType<typeof loadAllPresets>,
): RunQuestions {
  const unavailable = workspaceUnavailableReason(status);
  if (unavailable) throw new FlowBlockedError("workspace", unavailable);
  const arm = saved.flatMap((card) => {
    const tools = unarmedCapabilities(card, presets);
    return tools.length > 0 ? [{ card, tools }] : [];
  });
  // The other questions are asked about the cards as they will run.
  const arming = new Set(arm.map((a) => a.card.id));
  const cards = saved.map((c) =>
    arming.has(c.id) ? { ...c, unattended: true } : c,
  );
  const direct = cards.filter((c) => anySiteProblem(c, presets) != null);
  return {
    arm,
    request: cards.some((c) => WANTS_REQUEST.test(c.prompt)),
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
  return (
    q.arm.length === 0 &&
    !q.request &&
    q.folder.length === 0 &&
    q.web.length === 0 &&
    q.direct.length === 0
  );
}

/**
 * Record the user's answers on the cards they were asked about. `anySite` is
 * the choice for `web`; approving the run allows the `direct` cards. What was
 * allowed for one run only (`arm`) is left out: see {@link cardsForThisRun}.
 */
export function applyRunAnswers(
  cards: readonly WorkflowCard[],
  q: RunQuestions,
  anySite: boolean,
): WorkflowCard[] {
  const once = new Set(q.arm.map((a) => a.card.id));
  const lasting = (list: WorkflowCard[]) =>
    new Set(list.map((c) => c.id).filter((id) => !once.has(id)));
  const folder = lasting(q.folder);
  const web = new Set(q.web.map((w) => w.card.id));
  const allowed = lasting(q.direct);
  return cards.map((c) => {
    let next = c;
    if (folder.has(c.id)) next = approveForWorkspace(next, q.root);
    if (web.has(c.id)) next = { ...next, egressAck: anySite };
    if (allowed.has(c.id)) next = { ...next, egressAck: true };
    return next;
  });
}

/**
 * The cards as this one run executes them: the saved answers, plus what holds
 * for this run only, i.e. the tools of the `arm` cards and the user's request,
 * which joins the instructions of every card as the user's own words.
 */
export function cardsForThisRun(
  answered: readonly WorkflowCard[],
  q: RunQuestions,
  request: string,
): WorkflowCard[] {
  const once = new Set(q.arm.map((a) => a.card.id));
  const direct = new Set(q.direct.map((c) => c.id));
  const asked = request.trim();
  return answered.map((c) => {
    let next = c;
    if (once.has(c.id)) {
      next = approveForWorkspace({ ...next, unattended: true }, q.root);
      if (direct.has(c.id)) next = { ...next, egressAck: true };
    }
    return asked
      ? {
          ...next,
          prompt: `${next.prompt}\n\nThe user's request for this run:\n${asked}`,
        }
      : next;
  });
}
