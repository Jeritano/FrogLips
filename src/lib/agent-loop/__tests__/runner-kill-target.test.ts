// Ending a process names it before it is approved, and signals only that one.

import { afterEach, describe, expect, it, vi } from "vitest";

const target = {
  pid: 4321,
  signal: "TERM",
  name: "node",
  path: "/opt/homebrew/bin/node",
  command: "node /w/server.js",
  started: "1700000000.000001",
};

const m = vi.hoisted(() => ({
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
  killTarget: vi.fn(async (_pid: number, _signal?: string): Promise<unknown> => ({})),
  kill: vi.fn(async (_pid: number, _signal: string, _started: string) => ({})),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentKillTarget: m.killTarget,
    agentKillProcess: m.kill,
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

function backend(args: object) {
  const responses: object[] = [
    {
      message: {
        content: "",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "kill_process", arguments: args } },
        ],
      },
      prompt_eval_count: 1,
      eval_count: 1,
    },
    { message: { content: "ok" }, prompt_eval_count: 1, eval_count: 1 },
  ];
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(responses[Math.min(i++, 1)]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

function opts(confirm: (...a: unknown[]) => Promise<ConfirmDecision>): AgentRunOptions {
  return {
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "stop the server" }],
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

describe("kill target", () => {
  it("names the process in the approval and signals only that one", async () => {
    m.killTarget.mockResolvedValueOnce(target);
    backend({ pid: 4321, signal: "sigterm" });
    const confirm = vi.fn(
      async (..._a: unknown[]): Promise<ConfirmDecision> => ({ approve: true, reason: "user_allow" }),
    );
    await runAgentLoop(opts(confirm));
    expect(m.killTarget).toHaveBeenCalledWith(4321, "sigterm");
    expect(confirm).toHaveBeenCalledWith(
      "kill_process",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ kill: target }),
    );
    expect(m.kill).toHaveBeenCalledWith(4321, "TERM", "1700000000.000001");
  });

  it("asks nothing and sends nothing when the native side refuses the target", async () => {
    m.killTarget.mockRejectedValueOnce(
      JSON.stringify({ ok: false, kind: "permission_denied", message: "process 1 is Froglips itself" }),
    );
    backend({ pid: 4321 });
    const confirm = vi.fn(
      async (..._a: unknown[]): Promise<ConfirmDecision> => ({ approve: true, reason: "user_allow" }),
    );
    await runAgentLoop(opts(confirm));
    expect(confirm).not.toHaveBeenCalled();
    expect(m.kill).not.toHaveBeenCalled();
    const rows = m.audit.mock.calls.map((c) => c[0]);
    expect(rows[rows.length - 1]?.error_kind).toBe("permission_denied");
  });
});
