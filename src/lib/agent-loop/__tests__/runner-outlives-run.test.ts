import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * A tool whose effect outlasts the run asks a person on every call: the
 * per-run "allow remaining actions" choice and approve-all do not cover it.
 */

const { writeMock } = vi.hoisted(() => ({
  writeMock: vi.fn(async (_p: string, _c: string) => undefined),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    // The daemon reports the test model as running on this Mac.
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentWriteFile: writeMock,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { OUTLIVES_RUN_TOOLS, DANGEROUS_TOOLS, classifyToolRisk } from "../dispatch";
import { runAgentLoop } from "../runner";

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: "function", function: { name, arguments: args } };
}

function scriptedFetch(turns: unknown[][]) {
  const responses = [
    ...turns.map((tool_calls) => ({
      message: { content: "", tool_calls },
      prompt_eval_count: 1,
      eval_count: 1,
    })),
    { message: { content: "done" }, prompt_eval_count: 1, eval_count: 1 },
  ];
  let i = 0;
  return vi.fn(
    async () =>
      new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

describe("tools whose effect outlasts the run", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are dangerous and above normal risk", async () => {
    for (const t of OUTLIVES_RUN_TOOLS) {
      expect(DANGEROUS_TOOLS.has(t), t).toBe(true);
      expect(await classifyToolRisk(t, { content: "x", text: "x" }), t).not.toBe("normal");
    }
  });

  it("ask again after the run was trusted", async () => {
    vi.stubGlobal(
      "fetch",
      scriptedFetch([
        [call("w", "write_file", { path: "notes.txt", content: "a" })],
        [
          call("r", "remember", { content: "a fact" }),
          call("c", "clipboard_set", { text: "echo hi" }),
          call("f", "create_flow", {
            name: "Daily check",
            steps: [{ title: "Read", role: "researcher", instructions: "read notes" }],
          }),
        ],
        // The trusted run still covers an ordinary write.
        [call("w2", "write_file", { path: "notes2.txt", content: "b" })],
      ]),
    );
    const asked: string[] = [];
    let last: Message[] = [];
    await runAgentLoop({
      model: "test",
      messages: [{ conversation_id: 1, role: "user", content: "go" }],
      conversationId: 1,
      workspaceRoot: "/Users/tester/projects/app",
      onUpdate: (m: Message[]) => (last = m),
      onStatusChange: () => {},
      onMetrics: () => {},
      requestConfirmation: async (tool) => {
        asked.push(tool);
        return tool === "write_file"
          ? { approve: true, trustRun: true, reason: "user_allow" }
          : { approve: false, reason: "user_deny" };
      },
      signal: new AbortController().signal,
    });
    expect(asked).toEqual(["write_file", "remember", "clipboard_set", "create_flow"]);
    expect(writeMock).toHaveBeenCalledTimes(2);
    const denied = last.filter((m) => ["r", "c", "f"].includes(m.tool_call_id ?? ""));
    expect(denied).toHaveLength(3);
    for (const m of denied) expect(m.content).toContain("permission_denied");
  });
});
