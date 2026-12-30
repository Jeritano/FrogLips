/* ── What a card can actually do ─────────────────────────────────────────────
 *
 * One answer shared by the runner (which enforces it) and the Arm banner (which
 * shows it), so what the user approves is what runs.
 */

import type { WorkflowCard } from "../../types";
import type { loadAllPresets } from "../agent-presets";
import { DANGEROUS_TOOLS, OUTLIVES_RUN_TOOLS, SHELL_TOOL } from "../agent-loop/dispatch";
import { lazyDerivedSet } from "../agent-loop/lazy-set";
import { isMcpToolName } from "../agent-loop/mcp-tools";
import { TOOL_REGISTRY } from "../agent-loop/tool-registry";
import type { AgentRunOptions } from "../agent-loop/types";
import { intersectAllowlists as intersectRunAllowlists } from "../agent-loop/allowlist";
import {
  hostsNamedIn as hostsNamedByUser,
  inexactHostsNamedIn,
} from "../agent-loop/egress";
import { FlowBlockedError } from "./review";
import { stripHiddenChars } from "../hidden-text";

type Presets = ReturnType<typeof loadAllPresets>;

/** Tool names a card may use. `null` = every tool, MCP servers included. */
export type Allowlist = readonly string[] | null;

/** Tools both lists permit. `null` is "no restriction"; `[]` is "nothing". */
export function intersectAllowlists(a: Allowlist, b: Allowlist): Allowlist {
  return intersectRunAllowlists(a, b) ?? null;
}

/** The `toolAllowlist` run option for an allowlist. In run options an empty
 *  list means no tools at all, the same as here. */
export function toRunAllowlist(list: Allowlist): string[] | undefined {
  return list == null ? undefined : [...list];
}

/** Inverse of {@link toRunAllowlist} for a list already in run options. */
export function fromRunAllowlist(list: string[] | null | undefined): Allowlist {
  return list ?? null;
}

/** A role's own tools. A role that lists none grants every tool. */
export function presetAllowlist(
  presets: Presets,
  presetId: string | null | undefined,
): Allowlist {
  const tools = presets.find((p) => p.id === presetId)?.allowedTools ?? [];
  return tools.length > 0 ? tools : null;
}

/** The card's own list wins when it names any tool, else its role decides. */
export function cardAllowlist(card: WorkflowCard, presets: Presets): Allowlist {
  return card.tools.length > 0
    ? card.tools
    : presetAllowlist(presets, card.preset);
}

/** The shell command this card runs by itself, or null. Only the critic node
 *  executes one. */
export function cardVerifyCommand(card: WorkflowCard): string | null {
  if (card.nodeType !== "critic") return null;
  const cmd = card.nodeConfig?.verifyCmd?.trim();
  return cmd ? cmd : null;
}

/** Run arbitrary code, so they can read local files and reach the network. */
const CODE_EXEC_TOOLS = new Set([
  SHELL_TOOL,
  "run_code",
  "task_create",
  "applescript_run",
]);
const LOCAL_CATEGORIES = new Set(["Filesystem", "Git", "Memory/RAG", "macOS"]);
const WEB_CATEGORIES = new Set(["Web", "Browser"]);

const LOCAL_READ_TOOLS = lazyDerivedSet(() => [
  ...CODE_EXEC_TOOLS,
  // Earlier runs of this flow may have recorded file contents.
  "workflow_get_prior_run",
  "find_definition",
  "find_references",
  "screenshot",
  "cu_screenshot",
  "list_processes",
  "poll_watch",
  ...TOOL_REGISTRY.filter(
    (d) => LOCAL_CATEGORIES.has(d.category) && d.sideEffect === "read",
  ).map((d) => d.name),
]);
/** Tools that send a request to a site. The flow's site limit applies to them. */
const WEB_REQUEST_TOOLS = lazyDerivedSet(() =>
  TOOL_REGISTRY.filter((d) => WEB_CATEGORIES.has(d.category)).map(
    (d) => d.name,
  ),
);

/** Any granted tool in `set`; MCP tools count for every set unless excluded. */
function grants(
  list: Allowlist,
  set: ReadonlySet<string>,
  mcp = true,
): boolean {
  return (
    list == null || list.some((t) => set.has(t) || (mcp && isMcpToolName(t)))
  );
}

export function canReadLocalData(
  card: WorkflowCard,
  presets: Presets,
): boolean {
  return (
    cardVerifyCommand(card) != null ||
    grants(cardAllowlist(card, presets), LOCAL_READ_TOOLS)
  );
}

/**
 * True when commands it runs or MCP servers it calls can reach the network on
 * their own. The site limit does not cover them.
 */
export function reachesNetworkDirectly(
  card: WorkflowCard,
  presets: Presets,
): boolean {
  return (
    cardVerifyCommand(card) != null ||
    grants(cardAllowlist(card, presets), CODE_EXEC_TOOLS)
  );
}

/** True when the card has web tools, the ones the site limit governs. */
export function sendsWebRequests(
  card: WorkflowCard,
  presets: Presets,
): boolean {
  return grants(cardAllowlist(card, presets), WEB_REQUEST_TOOLS, false);
}

/** True when the card can send anything off this Mac, its own command included. */
export function canReachWeb(card: WorkflowCard, presets: Presets): boolean {
  return (
    sendsWebRequests(card, presets) || reachesNetworkDirectly(card, presets)
  );
}

/**
 * True when text from this Mac could leave through the card's web tools: it
 * reads local data itself, or a card earlier in the run does and hands it over.
 */
export function readsAndReachesWeb(
  card: WorkflowCard,
  presets: Presets,
  upstream: readonly WorkflowCard[] = [],
): boolean {
  return (
    canReachWeb(card, presets) &&
    [card, ...upstream].some((c) => canReadLocalData(c, presets))
  );
}

/**
 * True when the card runs shell commands or MCP tools without asking. No site
 * limit covers them, so it runs only once the user allows any site.
 */
export function needsAnySite(card: WorkflowCard, presets: Presets): boolean {
  return card.unattended === true && reachesNetworkDirectly(card, presets);
}

/** True when the user decides whether the card may contact any site. */
export function hasSiteChoice(card: WorkflowCard, presets: Presets): boolean {
  return sendsWebRequests(card, presets) || needsAnySite(card, presets);
}

/** Why the card may not run until the user allows any site, or null. */
export function anySiteProblem(
  card: WorkflowCard,
  presets: Presets,
): string | null {
  if (card.egressAck === true || !needsAnySite(card, presets)) return null;
  return (
    `Card "${card.name}" runs shell commands or MCP tools without asking. They ` +
    `can read data from this Mac and send it to any site. Open the card and ` +
    `tick "Let it send requests to any site", or turn off auto-approve.`
  );
}

/** Throw unless every card that needs it may contact any site. */
export function assertAnySiteAllowed(
  cards: readonly WorkflowCard[],
  presets: Presets,
): void {
  for (const card of cards) {
    const problem = anySiteProblem(card, presets);
    if (problem) throw new FlowBlockedError("egress", problem);
  }
}

/** Hosts the card's own prompt names, read exactly as the run's site rule
 *  reads a saved prompt (links and bare host names, outside quoted data),
 *  from the text the run sends: without hidden characters. */
export function hostsNamedIn(text: string): string[] {
  return hostsNamedByUser(stripHiddenChars(text), true);
}

/** Addresses in the card's prompt that name no exact site (such as a
 *  wildcard), read the same way; the card may not contact them. */
export function inexactHostsInPrompt(text: string): string[] {
  return inexactHostsNamedIn(stripHiddenChars(text));
}

/**
 * Egress rule for a card's run. Nobody answers prompts during a flow, so once
 * the run holds local or untrusted content its requests stay with the hosts
 * the prompt names, unless the user allowed any site for this card.
 */
export function cardEgressPolicy(
  card: WorkflowCard,
): NonNullable<AgentRunOptions["egressPolicy"]> {
  return card.egressAck === true
    ? { mode: "allow" }
    : { mode: "deny", allowedHosts: hostsNamedIn(card.prompt) };
}

/** Tools (and the card's own command) that need approval before they run. */
export function dangerousCapabilities(
  card: WorkflowCard,
  presets: Presets,
): string[] {
  const named = (cardAllowlist(card, presets) ?? []).filter(
    (t) => DANGEROUS_TOOLS.has(t) || isMcpToolName(t),
  );
  return cardVerifyCommand(card)
    ? [...named, "a verify command"]
    : [...named];
}

/**
 * What an un-armed card would be refused in a Flow run: {@link
 * dangerousCapabilities} without the tools that ask the person each time,
 * whatever the card's arming. Empty for an armed card.
 */
export function unarmedCapabilities(
  card: WorkflowCard,
  presets: Presets,
): string[] {
  if (card.unattended === true) return [];
  return dangerousCapabilities(card, presets).filter(
    (t) => !OUTLIVES_RUN_TOOLS.has(t),
  );
}

/** Tools the card can name whose effect outlasts the run. Each call asks the
 *  person in a run they started; a scheduled run neither offers nor runs them. */
export function needsPersonTools(card: WorkflowCard, presets: Presets): string[] {
  const list = cardAllowlist(card, presets);
  return list == null
    ? [...OUTLIVES_RUN_TOOLS].sort()
    : list.filter((t) => OUTLIVES_RUN_TOOLS.has(t));
}

export interface ModelUse {
  /** What the model does in this card, e.g. "Critic". */
  purpose: string;
  /** Null = whatever model is loaded when the flow runs. */
  model: string | null;
  backend: string | null;
}

/** Every model a card can call, with the backend it would use. */
export function cardModels(card: WorkflowCard): ModelUse[] {
  const cfg = card.nodeConfig ?? {};
  const uses: ModelUse[] = [
    {
      purpose: "Card",
      model: card.model || null,
      backend: card.backend || null,
    },
  ];
  const add = (
    purpose: string,
    model?: string | null,
    backend?: string | null,
  ) => {
    if (model || backend) {
      uses.push({ purpose, model: model || null, backend: backend || null });
    }
  };
  switch (card.nodeType) {
    case "moa":
    case "consistency":
      add("Synthesis", cfg.synthModel, cfg.synthBackend);
      break;
    case "critic":
      add("Critic", cfg.criticModel, cfg.criticBackend);
      break;
    case "cascade":
      add("Critic", cfg.criticModel, cfg.criticBackend);
      add("Escalation", cfg.escalateModel, cfg.escalateBackend);
      break;
    case "router":
      add("Classifier", cfg.routerModel, cfg.routerBackend);
      for (const r of cfg.routes ?? [])
        add(`Route "${r.label}"`, r.model, r.backend);
      break;
  }
  return uses;
}

export interface RouteGrant {
  label: string;
  role: string;
  tools: Allowlist;
}

/** Each route's role with the tools it keeps: never more than the card has. */
export function routeGrants(
  card: WorkflowCard,
  presets: Presets,
): RouteGrant[] {
  if (card.nodeType !== "router") return [];
  const own = cardAllowlist(card, presets);
  return (card.nodeConfig?.routes ?? []).map((r) => ({
    label: r.label,
    role: r.preset || card.preset,
    tools: r.preset
      ? intersectAllowlists(own, presetAllowlist(presets, r.preset))
      : own,
  }));
}
