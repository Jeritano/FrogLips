/* Which tools a run may call at all: allowlist (absent = all, [] = none),
 * tools and MCP servers switched off, and the Computer Use switch. */

import type { McpServerConfig } from "../../types";
import { api } from "../tauri-api";
import { COMPUTER_USE_TOOLS, OUTLIVES_RUN_TOOLS } from "./dispatch";
import { listAllows } from "./allowlist";
import { isMcpToolName, parseMcpToolName } from "./mcp-tools";
import { REGISTRY_BY_NAME } from "./tool-registry";
import type { RunOrigin } from "./types";
import { isActiveRun, type ScratchpadRun } from "../workflow/scratchpad";

export interface ToolPermissions {
  /** Tools the run may call; null = no allowlist in effect. */
  allow: ReadonlySet<string> | null;
  /** Tools the user switched off globally. */
  disabled: ReadonlySet<string>;
  /** MCP servers the user switched off. */
  disabledMcpServers: ReadonlySet<string>;
  /** Whether desktop-control (cu_*) tools are enabled on this machine. */
  computerUse: boolean;
  /** The Flow run this run belongs to; null outside a Flow. */
  flowRun: ScratchpadRun | null;
  /** Nobody can answer an approval in this run: tools only a person may
   *  approve are neither offered nor run. */
  noPersonToAsk: boolean;
}

export interface PermissionSources {
  toolAllowlist?: readonly string[] | null;
  disabledTools?: readonly string[] | null;
  mcpServerConfigs?: readonly McpServerConfig[] | null;
  computerUseEnabled?: boolean;
  /** Handle of the Flow run the caller belongs to, if any. */
  workflowPad?: ScratchpadRun | null;
  /** True when nobody can answer an approval in this run. */
  noPersonToAsk?: boolean;
}

export type PermissionCheck =
  | { ok: true }
  | {
      ok: false;
      kind:
        | "tool_not_allowed"
        | "tool_disabled"
        | "computer_use_disabled"
        | "not_in_workflow";
      message: string;
    };

export function resolvePermissions(src: PermissionSources): ToolPermissions {
  return {
    allow: src.toolAllowlist == null ? null : new Set(src.toolAllowlist),
    disabled: new Set(src.disabledTools ?? []),
    disabledMcpServers: new Set(
      (src.mcpServerConfigs ?? [])
        .filter((s) => s.enabled === false)
        .map((s) => s.name),
    ),
    computerUse: src.computerUseEnabled === true,
    flowRun: src.workflowPad ?? null,
    noPersonToAsk: src.noPersonToAsk === true,
  };
}

/** The tool and MCP server switches as saved in Skills & Tools. */
export interface SavedSwitches {
  disabledTools: string[];
  mcpServerConfigs: McpServerConfig[];
  computerUse: boolean;
}

/** Read the saved switches; null when the settings cannot be read. */
export async function loadSavedSwitches(): Promise<SavedSwitches | null> {
  try {
    const s = await api.settingsGet();
    if (!s || typeof s !== "object") return null;
    return {
      disabledTools: Array.isArray(s.disabled_tools) ? s.disabled_tools : [],
      mcpServerConfigs: Array.isArray(s.mcp_servers) ? s.mcp_servers : [],
      computerUse: s.computer_use_enabled === true,
    };
  } catch {
    return null;
  }
}

/**
 * The caller's switches plus the saved ones. A caller can switch more off but
 * never turn back on what the user switched off.
 */
export function withSavedSwitches<T extends PermissionSources>(
  src: T,
  saved: SavedSwitches | null,
): T & {
  disabledTools: string[];
  mcpServerConfigs: McpServerConfig[];
  computerUseEnabled: boolean;
} {
  return {
    ...src,
    computerUseEnabled:
      src.computerUseEnabled === true && (saved ? saved.computerUse : true),
    disabledTools: [
      ...new Set([...(src.disabledTools ?? []), ...(saved?.disabledTools ?? [])]),
    ],
    mcpServerConfigs: [
      ...(src.mcpServerConfigs ?? []),
      ...(saved?.mcpServerConfigs ?? []),
    ],
  };
}

/** True for a Flow card or remote run, or anything started from one. */
export function isUnattendedOrigin(origin: RunOrigin | undefined): boolean {
  let o = origin;
  while (o?.parent) o = o.parent;
  return o?.kind === "flow" || o?.kind === "remote";
}

/**
 * True when nobody may be watching the run: a Flow card or remote run, or a
 * run whose origin does not say otherwise and that belongs to no chat
 * (conversation 0) or to a recorded Flow run. Subagents count as their root.
 */
export function isUnattendedRun(
  opts: { origin?: RunOrigin; conversationId: number; workflowRunId?: number | null },
): boolean {
  if (isUnattendedOrigin(opts.origin)) return true;
  let root = opts.origin;
  while (root?.parent) root = root.parent;
  if (root && root.kind !== "subagent") return false;
  return opts.conversationId === 0 || opts.workflowRunId != null;
}

/** Permissions for a call made outside any run: no lists, no desktop control. */
export const DEFAULT_PERMISSIONS: ToolPermissions = resolvePermissions({});

/** True for the tools that act on a Flow run's scratchpad and saved skills. */
export function isWorkflowOnlyTool(name: string): boolean {
  return REGISTRY_BY_NAME.get(name)?.scope === "workflow-only";
}

export function checkToolPermission(
  perms: ToolPermissions,
  name: string,
): PermissionCheck {
  // Only the cards of the Flow run whose pad is in use (and their helpers) may
  // read or change that run's scratchpad and skills.
  if (isWorkflowOnlyTool(name) && !isActiveRun(perms.flowRun)) {
    return {
      ok: false,
      kind: "not_in_workflow",
      message: `Tool '${name}' works only inside a running Flow card.`,
    };
  }
  if (perms.allow && !listAllows(perms.allow, name)) {
    return {
      ok: false,
      kind: "tool_not_allowed",
      message: `Tool '${name}' is not enabled for this conversation.`,
    };
  }
  if (perms.noPersonToAsk && OUTLIVES_RUN_TOOLS.has(name)) {
    return {
      ok: false,
      kind: "tool_not_allowed",
      message: `For tool '${name}', a person must approve each call, and nobody can in this run. Continue without it, and report what it would have done.`,
    };
  }
  if (perms.disabled.has(name)) {
    return {
      ok: false,
      kind: "tool_disabled",
      message: `Tool '${name}' is turned off in Skills & Tools. Continue without it, or tell the user it has to be turned back on.`,
    };
  }
  if (isMcpToolName(name)) {
    if (!parseMcpToolName(name)) {
      return {
        ok: false,
        kind: "tool_not_allowed",
        message: `Tool '${name}' does not name a known MCP server.`,
      };
    }
    // A server name may itself contain the separator, so compare whole names.
    const off = [...perms.disabledMcpServers].find((s) =>
      name.startsWith(`mcp__${s}__`),
    );
    if (off !== undefined) {
      return {
        ok: false,
        kind: "tool_disabled",
        message: `MCP server '${off}' is turned off in Skills & Tools. Continue without it, or tell the user it has to be turned back on.`,
      };
    }
  }
  if (!perms.computerUse && COMPUTER_USE_TOOLS.has(name)) {
    return {
      ok: false,
      kind: "computer_use_disabled",
      message:
        "Computer Use is turned off. The user must turn it on in Agent settings (Advanced view, Computer Use) and grant macOS Accessibility before cu_* tools can run.",
    };
  }
  return { ok: true };
}

/** Convenience predicate for filtering advertised tools. */
export function isToolPermitted(perms: ToolPermissions, name: string): boolean {
  return checkToolPermission(perms, name).ok;
}

/** Restrict `perms` to `tools`. Never adds a tool the run did not have. */
export function narrowPermissions(
  perms: ToolPermissions,
  tools: Iterable<string>,
): ToolPermissions {
  const requested = [...tools];
  const current = perms.allow;
  return {
    ...perms,
    allow: new Set(
      current ? requested.filter((t) => listAllows(current, t)) : requested,
    ),
  };
}

export { allowlistFromSelection, intersectAllowlists } from "./allowlist";
