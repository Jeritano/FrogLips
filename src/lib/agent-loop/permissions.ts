/* Which tools a run may call at all: allowlist (absent = all, [] = none),
 * tools and MCP servers switched off, and the Computer Use switch. */

import type { McpServerConfig } from "../../types";
import { COMPUTER_USE_TOOLS } from "./dispatch";
import { isMcpToolName, parseMcpToolName } from "./mcp-tools";

export interface ToolPermissions {
  /** Tools the run may call; null = no allowlist in effect. */
  allow: ReadonlySet<string> | null;
  /** Tools the user switched off globally. */
  disabled: ReadonlySet<string>;
  /** MCP servers the user switched off. */
  disabledMcpServers: ReadonlySet<string>;
  /** Whether desktop-control (cu_*) tools are enabled on this machine. */
  computerUse: boolean;
}

export interface PermissionSources {
  toolAllowlist?: readonly string[] | null;
  disabledTools?: readonly string[] | null;
  mcpServerConfigs?: readonly McpServerConfig[] | null;
  computerUseEnabled?: boolean;
}

export type PermissionCheck =
  | { ok: true }
  | {
      ok: false;
      kind: "tool_not_allowed" | "tool_disabled" | "computer_use_disabled";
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
  };
}

/** Permissions for a call made outside any run: no lists, no desktop control. */
export const DEFAULT_PERMISSIONS: ToolPermissions = resolvePermissions({});

export function checkToolPermission(
  perms: ToolPermissions,
  name: string,
): PermissionCheck {
  if (perms.allow && !perms.allow.has(name)) {
    return {
      ok: false,
      kind: "tool_not_allowed",
      message: `Tool '${name}' is not enabled for this conversation.`,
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
        "Computer Use is turned off. The user must enable it in Settings → Computer Use (and grant macOS Accessibility) before cu_* tools can run.",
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
    allow: new Set(current ? requested.filter((t) => current.has(t)) : requested),
  };
}

export { allowlistFromSelection, intersectAllowlists } from "./allowlist";
