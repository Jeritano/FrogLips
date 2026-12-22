import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * A model can name any tool. A name that matches an object member (such as
 * `constructor`) is refused like any other unknown tool, and the run goes on.
 */

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    // The daemon reports the test model as running on this Mac.
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { parseToolArgs, redactArgsForAudit } from "../dispatch";
import { runAgentLoop } from "../runner";

const ODD_NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty"];

function scriptedFetch(names: string[]) {
  const responses = [
    {
      message: {
        content: "",
        tool_calls: names.map((name, i) => ({
          id: `tc-${i}`,
          type: "function",
          function: { name, arguments: { a: 1 } },
        })),
      },
      prompt_eval_count: 1,
      eval_count: 1,
    },
    { message: { content: "done" }, prompt_eval_count: 1, eval_count: 1 },
  ];
  let i = 0;
  return vi.fn(
    async () =>
      new Response(JSON.stringify(responses[Math.min(i++, 1)]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

describe("tool names that match object members", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("parse and audit like any unknown tool", () => {
    for (const name of ODD_NAMES) {
      expect(parseToolArgs(name, '{"a":1}'), name).toEqual({ ok: true, args: { a: 1 } });
      expect(redactArgsForAudit(name, { a: 1 }), name).toContain('"a"');
    }
    // A known tool still has its fields restored and trimmed.
    expect(redactArgsForAudit("write_file", { path: "p", content: "x".repeat(400) }).length).toBeLessThan(400);
  });

  it("are refused and the run carries on", async () => {
    vi.stubGlobal("fetch", scriptedFetch(ODD_NAMES));
    let last: Message[] = [];
    const final = await runAgentLoop({
      model: "test",
      messages: [{ conversation_id: 1, role: "user", content: "go" }],
      conversationId: 1,
      workspaceRoot: null,
      onUpdate: (m: Message[]) => (last = m),
      onStatusChange: () => {},
      onMetrics: () => {},
      requestConfirmation: async () => ({ approve: true }),
      signal: new AbortController().signal,
    });
    expect(final).toBe("done");
    const results = last.filter((m) => m.role === "tool");
    expect(results.map((m) => m.tool_call_id)).toEqual(ODD_NAMES.map((_, i) => `tc-${i}`));
    for (const r of results) expect(r.content).toContain('"ok":false');
  });
});
