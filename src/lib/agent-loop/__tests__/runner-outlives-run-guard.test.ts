import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * The runner itself keeps asking a person for a tool whose effect outlasts the
 * run, even where the risk check alone would let a policy or an advance
 * approval cover the call. Here every call is classified normal risk, so only
 * the rule for these tools stands between those approvals and the tool.
 */

const { writeMock, clipboardMock } = vi.hoisted(() => ({
  writeMock: vi.fn(async (_p: string, _c: string) => undefined),
  clipboardMock: vi.fn(async (_t: string) => undefined),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentWriteFile: writeMock,
    agentClipboardSet: clipboardMock,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

vi.mock("../risk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../risk")>()),
  classifyToolRisk: vi.fn(async () => "normal"),
}));

import { runAgentLoop } from "../runner";
import type { AgentRunOptions } from "../types";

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

async function run(
  turns: unknown[][],
  extra: Partial<AgentRunOptions>,
  answer: AgentRunOptions["requestConfirmation"],
): Promise<{ asked: string[]; last: Message[] }> {
  vi.stubGlobal("fetch", scriptedFetch(turns));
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
    requestConfirmation: async (tool, args, risk, ctx) => {
      asked.push(tool);
      return answer(tool, args, risk, ctx);
    },
    signal: new AbortController().signal,
    ...extra,
  });
  return { asked, last };
}

const LASTING = [
  call("r", "remember", { content: "a fact" }),
  call("c", "clipboard_set", { text: "echo hi" }),
];

describe("the runner's own rule for tools whose effect outlasts the run", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    writeMock.mockClear();
    clipboardMock.mockClear();
  });

  it("is not covered by a user-level policy that auto-approves the tool", async () => {
    const { asked, last } = await run(
      [[call("w", "write_file", { path: "notes.txt", content: "a" })], LASTING],
      {
        projectPolicy: {
          source_path: "/Users/tester/.config/froglips/policy.json",
          auto_approve_dangerous_tools: ["write_file", "remember", "clipboard_set"],
        },
      },
      async () => ({ approve: false, reason: "user_deny" }),
    );
    // The policy covers the ordinary write, not the lasting tools.
    expect(asked).toEqual(["remember", "clipboard_set"]);
    expect(writeMock).toHaveBeenCalledTimes(1);
    const denied = last.filter((m) => m.tool_call_id === "r" || m.tool_call_id === "c");
    for (const m of denied) expect(m.content).toContain("permission_denied");
  });

  it("is not covered by the per-run trust", async () => {
    const { asked } = await run(
      [
        [call("w", "write_file", { path: "notes.txt", content: "a" })],
        LASTING,
        // The trusted run still covers an ordinary write.
        [call("w2", "write_file", { path: "notes2.txt", content: "b" })],
      ],
      {},
      async (tool) =>
        tool === "write_file"
          ? { approve: true, trustRun: true, reason: "user_allow" }
          : { approve: false, reason: "user_deny" },
    );
    expect(asked).toEqual(["write_file", "remember", "clipboard_set"]);
    expect(writeMock).toHaveBeenCalledTimes(2);
    expect(clipboardMock).not.toHaveBeenCalled();
  });

  it("still lets a person approve the call", async () => {
    const { asked } = await run(
      [[call("c", "clipboard_set", { text: "echo hi" })]],
      {},
      async () => ({ approve: true, reason: "user_allow" }),
    );
    expect(asked).toEqual(["clipboard_set"]);
    expect(clipboardMock).toHaveBeenCalledWith("echo hi");
  });
});
