/* Risk level of a tool call, from the rule each dangerous tool declares.
 * A missing rule, failed classifier or unknown file target never yields "normal". */

import { personOnlyReason } from "./person-only";
import { api } from "../tauri-api";
import { logDiag } from "../diagnostics";
import { redactDiagDetail } from "./dispatch";
import { isMcpToolName } from "./mcp-tools";
import { REGISTRY_BY_NAME } from "./tool-registry";
import {
  holdsProtectedEntry,
  isSensitivePath,
  toolTargets,
} from "./tool-targets";
import type { Risk } from "./types";
import { argText, requestMethod } from "./tool-args";

/**
 * How a tool's risk is determined. The three fixed levels do not depend on the
 * arguments; a "by-…" rule inspects them.
 */
export type RiskRule =
  | "normal"
  | "privileged"
  | "destructive"
  /** Every file the call touches (tool-targets.ts). */
  | "by-files"
  /** The shell command in `command`. */
  | "by-command"
  /** Source code in `code`; never below privileged. */
  | "by-code"
  /** AppleScript in `script`; never below privileged. */
  | "by-script"
  /** HTTP method, body and auth header. */
  | "by-request"
  /** As above, for requests that always carry the user's stored key. */
  | "by-keyed-request";

const SEVERITY: Record<Risk, number> = {
  normal: 0,
  privileged: 1,
  "pipe-from-network": 2,
  destructive: 3,
};

function atLeast(floor: Risk, risk: Risk): Risk {
  return SEVERITY[risk] >= SEVERITY[floor] ? risk : floor;
}

/** Ask a native classifier; any failure or unknown answer is destructive. */
async function classified(
  what: string,
  call: () => Promise<string>,
): Promise<Risk> {
  try {
    const r = await call();
    return Object.prototype.hasOwnProperty.call(SEVERITY, r)
      ? (r as Risk)
      : "destructive";
  } catch (err) {
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: `classifyToolRisk: ${what} classifier failed — treating the call as destructive`,
      detail: redactDiagDetail(err),
    });
    return "destructive";
  }
}

async function requestRisk(
  args: Record<string, unknown>,
  keyed: boolean,
): Promise<Risk> {
  const headers =
    args.headers && typeof args.headers === "object"
      ? Object.keys(args.headers as Record<string, unknown>)
      : [];
  const hasAuth =
    keyed || headers.some((k) => k.toLowerCase() === "authorization");
  const risk = await classified("http", () =>
    api.agentClassifyHttp(requestMethod(args), hasAuth),
  );
  // A body can carry data out whatever the method is.
  const hasBody = argText(args.body).length > 0;
  return hasBody ? atLeast("privileged", risk) : risk;
}

const SHELL_LANGUAGES = new Set(["bash", "sh", "shell", "zsh"]);

/** Context of the run a call belongs to. */
export interface RiskContext {
  /** The run's explicitly chosen workspace, if any. */
  workspaceRoot?: string | null;
}

/**
 * Where a file target lands. Relative diff paths resolve against the
 * workspace, or home when none is set (`resolve_patch_path` in fs.rs).
 */
function resolvedTargets(
  fnName: string,
  paths: string[],
  ctx: RiskContext,
): string[] {
  if (fnName !== "apply_patch") return paths;
  const base = (ctx.workspaceRoot ?? "~").replace(/\/+$/, "");
  return paths.map((p) =>
    p.startsWith("/") || p.startsWith("~") ? p : `${base}/${p}`,
  );
}

export async function classifyToolRisk(
  fnName: string,
  args: Record<string, unknown>,
  ctx: RiskContext = {},
): Promise<Risk> {
  const risk = await riskByRule(fnName, args, ctx);
  return personOnlyReason(fnName, args) ? atLeast("privileged", risk) : risk;
}

async function riskByRule(
  fnName: string,
  args: Record<string, unknown>,
  ctx: RiskContext,
): Promise<Risk> {
  // MCP tools run out of process and describe themselves.
  if (isMcpToolName(fnName)) return "destructive";
  const descriptor = REGISTRY_BY_NAME.get(fnName);
  if (!descriptor) return "destructive";
  if (descriptor.irreversible) return "destructive";
  const rule = descriptor.risk ?? (descriptor.dangerous ? "privileged" : "normal");
  switch (rule) {
    case "normal":
    case "privileged":
    case "destructive":
      return rule;
    case "by-files": {
      const { writes, reads, complete } = toolTargets(fnName, args);
      if (!complete) return "destructive";
      const targets = resolvedTargets(fnName, [...writes, ...reads], ctx);
      if (targets.some((p) => isSensitivePath(p, ctx.workspaceRoot))) {
        return "destructive";
      }
      // A move takes its source away, and its destination becomes a folder a
      // protected entry may sit inside: neither may hold one.
      if (fnName === "move_path" && writes.some(holdsProtectedEntry)) {
        return "destructive";
      }
      return "normal";
    }
    case "by-command":
      return classified("shell", () =>
        api.agentClassifyShell(argText(args.command)),
      );
    case "by-code": {
      const lang = argText(args.language).toLowerCase();
      if (!SHELL_LANGUAGES.has(lang)) return "privileged";
      return atLeast(
        "privileged",
        await classified("shell", () =>
          api.agentClassifyShell(argText(args.code)),
        ),
      );
    }
    case "by-script":
      return atLeast(
        "privileged",
        await classified("applescript", () =>
          api.agentClassifyApplescript(argText(args.script)),
        ),
      );
    case "by-request":
      return requestRisk(args, false);
    case "by-keyed-request":
      return requestRisk(args, true);
    default:
      return "destructive";
  }
}
