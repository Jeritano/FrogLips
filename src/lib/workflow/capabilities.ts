/* ── What a card can actually do ─────────────────────────────────────────────
 *
 * One answer shared by the runner (which enforces it) and the Arm banner (which
 * shows it), so what the user approves is what runs.
 */

import type { WorkflowCard } from "../../types";
import type { loadAllPresets } from "../agent-presets";
import { DANGEROUS_TOOLS, SHELL_TOOL } from "../agent-loop/dispatch";
import { lazyDerivedSet } from "../agent-loop/lazy-set";
import { isMcpToolName } from "../agent-loop/mcp-tools";
import { TOOL_REGISTRY } from "../agent-loop/tool-registry";
import type { AgentRunOptions } from "../agent-loop/types";

type Presets = ReturnType<typeof loadAllPresets>;

/** Tool names a card may use. `null` = every tool, MCP servers included. */
export type Allowlist = readonly string[] | null;

/** Tools both lists permit. `null` is "no restriction"; `[]` is "nothing". */
export function intersectAllowlists(a: Allowlist, b: Allowlist): Allowlist {
  if (a == null) return b;
  if (b == null) return a;
  const allowed = new Set(b);
  return a.filter((t) => allowed.has(t));
}

/** Matches no tool. An empty list would read as "unrestricted" further down. */
const NO_TOOLS = "__no_tools__";

/** The `toolAllowlist` run option for an allowlist. */
export function toRunAllowlist(list: Allowlist): string[] | undefined {
  if (list == null) return undefined;
  return list.length > 0 ? [...list] : [NO_TOOLS];
}

/** Inverse of {@link toRunAllowlist} for a list already in run options. */
export function fromRunAllowlist(list: string[] | null | undefined): Allowlist {
  return list == null || list.length === 0 ? null : list;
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
const WEB_TOOLS = lazyDerivedSet(() => [
  ...CODE_EXEC_TOOLS,
  ...TOOL_REGISTRY.filter((d) => WEB_CATEGORIES.has(d.category)).map(
    (d) => d.name,
  ),
]);

function grants(list: Allowlist, set: ReadonlySet<string>): boolean {
  return list == null || list.some((t) => set.has(t) || isMcpToolName(t));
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

export function canReachWeb(card: WorkflowCard, presets: Presets): boolean {
  return grants(cardAllowlist(card, presets), WEB_TOOLS);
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

/** Hosts written as URLs in the card's own prompt. */
export function hostsNamedIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s"'`<>)\]]+/gi)) {
    try {
      const url = new URL(m[0].replace(/[.,;:!?]+$/, ""));
      hosts.add(url.hostname.toLowerCase().replace(/\.$/, ""));
    } catch {
      /* not a URL after all */
    }
  }
  return [...hosts];
}

/**
 * Egress rule for a card's run. Nobody answers prompts during a flow, so a card
 * that can read local data and reach the web is held to the hosts its prompt
 * names unless the user allowed the combination.
 */
export function cardEgressPolicy(
  card: WorkflowCard,
  presets: Presets,
  upstream: readonly WorkflowCard[] = [],
): NonNullable<AgentRunOptions["egressPolicy"]> {
  if (
    card.egressAck === true ||
    !readsAndReachesWeb(card, presets, upstream)
  ) {
    return { mode: "allow" };
  }
  return { mode: "deny", allowedHosts: hostsNamedIn(card.prompt) };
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
