// Background tasks a Flow or remote run starts with nobody to approve them stop
// when the run ends; one a person approved in the dialog keeps running.

import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
  taskCreate: vi.fn(async (command: string) => ({
    id: "task_7",
    command,
    status: "running",
    created_at: 1,
  })),
  taskCancel: vi.fn(async (_id: string) => undefined),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    taskCreate: m.taskCreate,
    taskCancel: m.taskCancel,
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

function opts(
  confirm: (...a: unknown[]) => Promise<ConfirmDecision>,
  extra: Partial<AgentRunOptions> = {},
): AgentRunOptions {
  return {
    ...extra,
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "start the server" }],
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

describe("background tasks of a run", () => {
  const start = () => toolCall("t1", "task_create", { command: "npm run dev" });

  it("stop with a scheduled run that started them", async () => {
    backend([start(), final("ok")]);
    const confirm = answer({ approve: true });
    await runAgentLoop(opts(confirm, { noPersonToAsk: true }));
    expect(m.taskCreate).toHaveBeenCalled();
    expect(m.taskCancel).toHaveBeenCalledWith("task_7");
  });

  it("stop with a remote run, also one its helper started", async () => {
    backend([start(), final("ok")]);
    const confirm = answer({ approve: true });
    await runAgentLoop(
      opts(confirm, {
        origin: { kind: "subagent", parent: { kind: "remote", label: "chat" } },
      }),
    );
    expect(m.taskCancel).toHaveBeenCalledWith("task_7");
  });

  it("stop with a Flow run someone can answer in, also one its helper started", async () => {
    const flow = { kind: "flow", label: "Card" } as const;
    for (const origin of [flow, { kind: "subagent", parent: flow } as const]) {
      m.taskCancel.mockClear();
      backend([start(), final("ok")]);
      await runAgentLoop(opts(answer({ approve: true }), { origin }));
      expect(m.taskCancel).toHaveBeenCalledWith("task_7");
    }
  });

  it("keep running after a chat, and after a person approved them", async () => {
    backend([start(), final("ok")]);
    await runAgentLoop(opts(answer({ approve: true }), { origin: { kind: "chat" } }));
    expect(m.taskCreate).toHaveBeenCalled();
    expect(m.taskCancel).not.toHaveBeenCalled();
    backend([start(), final("ok")]);
    await runAgentLoop(
      opts(answer({ approve: true, reason: "user_allow" }), {
        origin: { kind: "remote" },
      }),
    );
    expect(m.taskCancel).not.toHaveBeenCalled();
  });
});
