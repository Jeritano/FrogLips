/* A scripted model, native side and person for tests that drive the whole
 * agent loop. `log` tells what happened, in order. Use it with
 *   vi.mock("../../tauri-api", async () => (await import("./runner-world")).tauriApi());
 */

import { vi } from "vitest";
import type { Message } from "../../../types";
import type { AgentRunOptions, ConfirmDecision } from "../types";

/** One line per thing the loop did to the world:
 *  `<native call>`, `ask <tool>`, `audit <tool> <approval> <outcome> [kind]`. */
export const log: string[] = [];

type Native = (...args: never[]) => unknown;

/** Calls every run makes that say nothing about a gate. */
const HOUSEKEEPING = new Set([
  "agentRunBegin",
  "agentRunEnd",
  "agentSessionMetricsRecord",
  "claudeSkillList",
  "claudeSkillGet",
  "mcpListServers",
  "modelMetadata",
  "ollamaFitWindow",
  "ollamaListenerCheck",
  "ollamaServiceStatus",
  "policyLoad",
  "ragListCorpora",
  "settingsGet",
]);

const DEFAULTS: Record<string, Native> = {
  agentClassifyApplescript: async () => "normal",
  agentClassifyHttp: async () => "normal",
  agentClassifyShell: async () => "normal",
  agentCuInputTarget: async () => ({ pid: 5, name: "Notes" }),
  agentCuPointOwners: async (points: unknown[]) => points.map(() => "Notes"),
  agentCuScreenshot: async () => ({ image_b64: "UE5H", width: 1, height: 1 }),
  agentFileExists: async () => ({ exists: false }),
  agentFullAccessStop: async (_kind: string, text: string) => (/^rm /.test(text) ? "delete" : null),
  agentKillTarget: async (pid: number) => ({ pid, name: "node" }),
  agentListUndo: async () => [{ id: 9, path: "/p/a.ts", kind: "write_file", was_absent: false, folder: false }],
  agentReadFile: async (path: string) => ({ path, content: `text of ${path}`, total_bytes: 9 }),
  agentRunBegin: async () => {
    throw new Error("no lease in this test");
  },
  agentRunShell: async () => ({ stdout: "", stderr: "", exit_code: 0 }),
  agentShellReadsOnly: async () => false,
  claudeSkillList: async () => [],
  mcpListServers: async () => [],
  modelMetadata: async () => ({ context_length: null, vision: true, remote: false, source: "ollama" }),
  ollamaServiceStatus: async () => ({ cloud_bypass: null }),
  policyLoad: async () => null,
  ragListCorpora: async () => [],
  settingsGet: async () => ({ saved_apis: [], computer_use_enabled: true }),
};

/** Answers of the native side; a test may replace any of them. */
export const native: Record<string, Native> = { ...DEFAULTS };

/** Every audit row as it was sent. */
export const auditRows: Record<string, unknown>[] = [];

export function resetWorld(): void {
  log.length = 0;
  auditRows.length = 0;
  for (const k of Object.keys(native)) delete native[k];
  Object.assign(native, DEFAULTS);
}

export function tauriApi() {
  const api = new Proxy(
    {},
    {
      get: (_target, name: string) => (...args: unknown[]) => {
        if (name === "agentAuditRecord") {
          const row = args[0] as Record<string, unknown>;
          auditRows.push(row);
          log.push(
            ["audit", row.tool_name, row.approval, row.outcome, row.error_kind]
              .filter((x) => x != null)
              .join(" "),
          );
          return Promise.resolve();
        }
        if (!HOUSEKEEPING.has(name)) log.push(name);
        const answer = native[name] as ((...a: unknown[]) => unknown) | undefined;
        try {
          return Promise.resolve(answer ? answer(...args) : { ok: true });
        } catch (e) {
          return Promise.reject(e);
        }
      },
    },
  );
  return { api };
}

export type Call = [name: string, args: unknown];
/** One reply of the model: its text, or the calls it makes. */
export type Turn = string | Call[] | { text?: string; calls?: Call[]; cut?: boolean; status?: number };

export interface Finished {
  /** What the loop returned. */
  answer: string | null;
  /** The conversation as last shown. */
  messages: Message[];
  /** Request bodies, as sent to the model. */
  requests: { messages: Record<string, unknown>[]; tools?: { function: { name: string } }[] }[];
  /** Arguments of each question, without the run's stop signal. */
  asked: { tool: string; args: unknown; risk: unknown; context: Record<string, unknown> }[];
}

export const YES: ConfirmDecision = { approve: true, reason: "user_allow" };
export const NO: ConfirmDecision = { approve: false, reason: "user_deny" };

/** Run the loop over `turns`; after them the model says "done". The loop is
 *  loaded here: it imports the module this file stands in for. */
export async function runScript(
  turns: Turn[],
  options: Partial<AgentRunOptions> & {
    answer?: ConfirmDecision | ((tool: string) => ConfirmDecision | Promise<ConfirmDecision>);
  } = {},
): Promise<Finished> {
  const { runAgentLoop } = await import("../runner");
  const { answer = YES, ...rest } = options;
  const out: Finished = { answer: null, messages: [], requests: [], asked: [] };
  let turn = 0;
  let id = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { body?: string }) => {
      out.requests.push(JSON.parse(init?.body ?? "{}"));
      const next = turns[turn++] ?? "done";
      const reply = typeof next === "string" ? { text: next } : Array.isArray(next) ? { calls: next } : next;
      if (reply.status) return new Response("busy", { status: reply.status });
      const calls = (reply.calls ?? []).map(([name, args]) => ({
        id: `c${++id}`,
        type: "function",
        function: { name, arguments: args },
      }));
      return new Response(
        JSON.stringify({
          message: { content: reply.text ?? "", ...(calls.length ? { tool_calls: calls } : {}) },
          ...(reply.cut ? { done_reason: "length" } : {}),
        }),
        { status: 200 },
      );
    }),
  );
  out.answer = await runAgentLoop({
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "go" }],
    conversationId: 1,
    workspaceRoot: "/p",
    contextTokens: 200_000,
    onStatusChange: () => {},
    signal: new AbortController().signal,
    ...rest,
    onUpdate: (m) => {
      out.messages = m;
      rest.onUpdate?.(m);
    },
    requestConfirmation: async (tool, args, risk, context) => {
      log.push(`ask ${tool}`);
      const { signal: _signal, ...shown } = context ?? {};
      out.asked.push({ tool, args, risk, context: shown });
      return typeof answer === "function" ? answer(tool) : answer;
    },
  });
  return out;
}

/** The tool results of a finished run, read as JSON. */
export function results(run: Pick<Finished, "messages">): Record<string, unknown>[] {
  return run.messages
    .filter((m) => m.role === "tool")
    .map((m) => JSON.parse(m.content) as Record<string, unknown>);
}
