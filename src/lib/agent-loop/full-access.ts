/* Full access: the user's own choice, per project or everywhere, that the agent
 * works without asking. Only calls that delete for good, send something out in
 * their name, spend money, or press buttons in other apps still ask. */

import type { AgentFullAccess } from "../../types";
import { api } from "../tauri-api";
import { logDiag } from "../diagnostics";
import { isMcpToolName } from "./mcp-tools";
import { argText, requestMethod } from "./tool-args";
import { localAppUrl } from "./person-only";

const sameFolder = (a: string, b: string) =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** Is Full access on for this project (null = none chosen)? */
export function fullAccessOn(
  saved: AgentFullAccess | null | undefined,
  workspaceRoot: string | null | undefined,
): boolean {
  if (!saved) return false;
  if (saved.everywhere === true) return true;
  return (
    !!workspaceRoot &&
    (saved.projects ?? []).some((p) => sameFolder(p, workspaceRoot))
  );
}

/** Why a call asks although Full access is on. */
export type StopReason = "delete" | "message" | "money" | "screen" | "unknown";

export const STOP_TEXT: Record<StopReason, string> = {
  delete: "Full access is on, but this deletes something for good.",
  message:
    "Full access is on, but this sends something out in your name.",
  money: "Full access is on, but this may spend money.",
  screen:
    "Full access is on, but this presses buttons or keys in another app, which can send, buy or delete something.",
  unknown: "Full access is on, but Froglips could not check what this does.",
};

const STOPS: ReadonlySet<string> = new Set(Object.keys(STOP_TEXT));

/** Clicks and keys on the whole screen: what they press cannot be told. */
const SCREEN_TOOLS: ReadonlySet<string> = new Set([
  "cu_click",
  "cu_drag",
  "cu_type",
  "cu_key",
]);

/** An outside tool is judged by the words of its name. */
const MCP_WORDS: readonly [StopReason, RegExp][] = [
  [
    "money",
    /^(pay|payment|payments|buy|purchase|order|checkout|charge|refund|transfer|withdraw|deposit|trade|sell|invoice|subscribe|donate|book)$/,
  ],
  [
    "delete",
    /^(delete|remove|destroy|drop|purge|erase|wipe|trash|clear|truncate|uninstall|terminate)$/,
  ],
  [
    "message",
    /^(send|post|publish|reply|forward|comment|message|tweet|email|mail|sms|invite|share|notify|submit|merge|push|respond|dm)$/,
  ],
];

const SQL_DELETES = /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from)\b/i;

function mcpStop(name: string, args: Record<string, unknown>): StopReason | null {
  const tool = name.split("__").slice(2).join("_");
  const words = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  // "list_messages", "get_order": reading, whatever it reads.
  if (/^(get|list|read|search|find|fetch|describe|count|view|show|query)$/.test(words[0])) {
    return SQL_DELETES.test(JSON.stringify(args)) ? "delete" : null;
  }
  for (const [why, re] of MCP_WORDS) if (words.some((w) => re.test(w))) return why;
  return SQL_DELETES.test(JSON.stringify(args)) ? "delete" : null;
}

function requestStop(args: Record<string, unknown>): StopReason | null {
  if (localAppUrl(args.url)) return null;
  const method = requestMethod(args).toUpperCase();
  if (method === "DELETE") return "delete";
  const reads = ["GET", "HEAD", "OPTIONS"].includes(method);
  return reads && argText(args.body).length === 0 ? null : "message";
}

/**
 * Why this call still asks while Full access is on, or null when it runs.
 * A check that fails asks.
 */
export async function fullAccessStop(
  fnName: string,
  args: Record<string, unknown>,
): Promise<StopReason | null> {
  if (isMcpToolName(fnName)) return mcpStop(fnName, args);
  if (SCREEN_TOOLS.has(fnName)) return "screen";
  const ask = async (kind: string, text: unknown, language?: string) => {
    try {
      const why = await api.agentFullAccessStop(kind, argText(text), language);
      if (why == null) return null;
      return STOPS.has(why) ? (why as StopReason) : "unknown";
    } catch (err) {
      logDiag({
        level: "warn",
        source: "agent-loop",
        message: `Full access: ${kind} could not be checked, so it asks`,
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      return "unknown";
    }
  };
  switch (fnName) {
    case "run_shell":
    case "task_create":
      return ask("command", args.command);
    case "run_code":
      return ask("code", args.code, argText(args.language));
    case "applescript_run":
      return ask("applescript", args.script);
    case "browser_click":
      return ask("browser-click", args.selector);
    case "browser_fill":
      // Return sends the form the field is in.
      return /[\r\n]/.test(argText(args.value))
        ? ask("browser-click", args.selector)
        : null;
    case "http_request":
    case "call_api":
      return requestStop(args);
    case "workflow_delete_skill":
      return "delete";
    default:
      // delete_path moves to the Trash while Full access is on.
      return null;
  }
}
