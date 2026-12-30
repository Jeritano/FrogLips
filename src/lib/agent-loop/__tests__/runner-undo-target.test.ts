// An undo names the change it reverts before it is approved, and reverts only
// that change.

import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
  listUndo: vi.fn(async (): Promise<unknown[]> => [
    {
      id: 12,
      path: "/w/b.txt",
      kind: "move_path",
      taken_at_ms: 1,
      size_bytes: 0,
      was_absent: false,
      folder: false,
      moved_from: "/w/a.txt",
    },
  ]),
  undo: vi.fn(async (_id: number) => ({ path: "/w/b.txt", kind: "move_path" })),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentListUndo: m.listUndo,
    agentUndoLast: m.undo,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: m.audit,
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    settingsGet: vi.fn(async () => ({ saved_apis: [] })),
    claudeSkillList: vi.fn(async () => []),
    mcpListServers: vi.fn(async () => []),
  },
}));

import { runAgentLoop } from "../runner";
import type { AgentRunOptions, ConfirmDecision } from "../types";

function toolCall(id: string, name: string, args: object) {
  return {
    message: {
      content: "",
      tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
    },
    prompt_eval_count: 1,
    eval_count: 1,
  };
}

const final = (text: string) => ({
  message: { content: text },
  prompt_eval_count: 1,
  eval_count: 1,
});

function backend(responses: object[]) {
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(responses[i++] ?? final("done")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

const answer = (d: ConfirmDecision) => vi.fn(async (..._a: unknown[]) => d);

function opts(confirm: (...a: unknown[]) => Promise<ConfirmDecision>): AgentRunOptions {
  return {
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "undo that" }],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: () => {},
    onStatusChange: () => {},
    requestConfirmation: confirm,
    signal: new AbortController().signal,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const f of Object.values(m)) f.mockClear();
});

describe("undo target", () => {
  it("names the change in the approval and reverts only that one", async () => {
    backend([toolCall("t1", "agent_undo", {}), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(confirm).toHaveBeenCalledWith(
      "agent_undo",
      {},
      expect.anything(),
      expect.objectContaining({
        undo: expect.objectContaining({ id: 12, path: "/w/b.txt", moved_from: "/w/a.txt" }),
      }),
    );
    expect(m.undo).toHaveBeenCalledWith(12);
  });

  it("asks nothing and undoes nothing when there is no change to undo", async () => {
    m.listUndo.mockResolvedValueOnce([]);
    backend([toolCall("t1", "agent_undo", {}), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(confirm).not.toHaveBeenCalled();
    expect(m.undo).not.toHaveBeenCalled();
    const rows = m.audit.mock.calls.map((c) => c[0]);
    expect(rows[rows.length - 1]?.error_kind).toBe("undo_failed");
  });
});
