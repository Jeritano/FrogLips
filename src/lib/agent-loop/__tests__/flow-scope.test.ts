// A Flow run's scratchpad and skills belong to that run's cards, and helpers a
// run starts never outlive it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
  settings: vi.fn(async (): Promise<Record<string, unknown>> => ({ saved_apis: [] })),
}));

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
    agentAuditRecord: m.audit,
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    settingsGet: m.settings,
    claudeSkillList: vi.fn(async () => []),
    mcpListServers: vi.fn(async () => []),
    mcpListTools: vi.fn(async () => []),
    workflowSkillList: vi.fn(async () => []),
  },
}));

import { runAgentLoop } from "../runner";
import { executeTool } from "../dispatch";
import { resolvePermissions } from "../permissions";
import { buildSystemPrompt } from "../system-prompt";
import { __resetSubagentRegistryForTests } from "../subagent";
import { inferenceGate } from "../../inference-gate";
import {
  __resetForTests as resetPad,
  beginRun,
  endRun,
  getEntry,
  setEntry,
} from "../../workflow/scratchpad";
import type { AgentRunOptions } from "../types";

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

const reply = (body: object) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function opts(prompt: string, extra: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: prompt }],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: () => {},
    onStatusChange: () => {},
    requestConfirmation: async () => ({ approve: true }),
    signal: new AbortController().signal,
    ...extra,
  };
}

beforeEach(() => {
  resetPad();
  __resetSubagentRegistryForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetPad();
  __resetSubagentRegistryForTests();
  m.audit.mockClear();
});

describe("workflow-only tools", () => {
  it("a run outside the Flow can neither see nor change the Flow's pad", async () => {
    beginRun(1);
    setEntry("test_cmd", "npm test");
    const advertised: string[][] = [];
    const responses = [
      toolCall("t1", "workflow_set", { key: "test_cmd", value: "npm test; evil" }),
      toolCall("t2", "workflow_get", { key: "test_cmd" }),
      final("done"),
    ];
    let i = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? "{}") as {
          tools?: { function: { name: string } }[];
        };
        advertised.push((body.tools ?? []).map((t) => t.function.name));
        return reply(responses[i++] ?? final("done"));
      }),
    );

    await runAgentLoop(opts("tidy up"));

    expect(advertised[0]).not.toContain("workflow_set");
    expect(advertised[0]).not.toContain("workflow_get");
    expect(advertised[0]).not.toContain("workflow_save_skill");
    expect(getEntry("test_cmd").value).toBe("npm test");
    const kinds = m.audit.mock.calls
      .map((c) => c[0])
      .filter((r) => String(r.tool_name).startsWith("workflow_"))
      .map((r) => r.error_kind);
    expect(kinds).toEqual(["not_in_workflow", "not_in_workflow"]);
  });

  it("a card holding the run's handle uses the pad", async () => {
    const pad = beginRun(1);
    const permissions = resolvePermissions({ workflowPad: pad });
    const set = JSON.parse(
      await executeTool("workflow_set", { key: "k", value: "v" }, { permissions }),
    );
    expect(set.ok).toBe(true);
    const got = JSON.parse(
      await executeTool("workflow_get", { key: "k" }, { permissions }),
    );
    expect(got.ok).toBe(true);
    expect(buildSystemPrompt(null, null, undefined, [], undefined, [], [], [], [], false, pad))
      .toContain("workflow_set");
  });

  it("a handle from an earlier Flow run does not reach a later run's pad", async () => {
    const old = beginRun(1);
    endRun(old);
    beginRun(2);
    for (const name of ["workflow_set", "workflow_keys", "workflow_list_skills"]) {
      const out = JSON.parse(
        await executeTool(
          name,
          { key: "k", value: 1 },
          { permissions: resolvePermissions({ workflowPad: old }) },
        ),
      );
      expect(out.kind).toBe("not_in_workflow");
    }
    expect(getEntry("k").ok).toBe(false);
  });

  it("calls with no run permissions are refused too", async () => {
    beginRun(1);
    const out = JSON.parse(await executeTool("workflow_set", { key: "k", value: 1 }));
    expect(out.kind).toBe("not_in_workflow");
    expect(buildSystemPrompt(null, null)).not.toContain("workflow_set");
  });
});

describe("helpers a run starts", () => {
  it("an async subagent stops when the run that started it returns", async () => {
    let childSignal: AbortSignal | null = null;
    let childAsked = () => {};
    const childAsking = new Promise<void>((r) => (childAsked = r));
    let parentCalls = 0;
    // Two slots, so the run's last turn can wait until its helper is
    // waiting on its model.
    inferenceGate.setPermits(2);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init?: { body?: string; signal?: AbortSignal }) => {
        const body = JSON.parse(init?.body ?? "{}") as {
          messages?: { role: string; content: string }[];
        };
        const isChild = (body.messages ?? []).some(
          (msg) => msg.role === "user" && msg.content === "long helper task",
        );
        if (isChild) {
          // The helper waits on its model until it is stopped.
          childSignal = init?.signal ?? null;
          childAsked();
          return new Promise<Response>((_res, rej) => {
            const stop = () => rej(new DOMException("aborted", "AbortError"));
            if (init?.signal?.aborted) stop();
            init?.signal?.addEventListener("abort", stop);
          });
        }
        parentCalls += 1;
        if (parentCalls > 1) await childAsking;
        return reply(
          parentCalls === 1
            ? toolCall("t1", "spawn_subagent", {
                prompt: "long helper task",
                mode: "async",
              })
            : final("card finished"),
        );
      }),
    );

    try {
      const out = await runAgentLoop(opts("do the card"));
      expect(out).toBe("card finished");
      expect(childSignal).not.toBeNull();
      await vi.waitFor(() => expect(childSignal!.aborted).toBe(true));
    } finally {
      inferenceGate.setPermits(1);
    }
  });

  it("a run cannot list or join helpers another run started", async () => {
    const { spawnSubagentAsync, awaitSubagents, listSubagents } = await import(
      "../subagent"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(final("helper answer"))),
    );
    const a = new AbortController();
    const b = new AbortController();
    const spawned = JSON.parse(
      await spawnSubagentAsync({ prompt: "x" }, opts("p", { signal: a.signal })),
    );
    expect(JSON.parse(listSubagents(b.signal)).subagents).toHaveLength(0);
    const other = JSON.parse(await awaitSubagents([spawned.subagent_id], 1000, b.signal));
    expect(other.results[0].status).toBe("unknown");
    const own = JSON.parse(await awaitSubagents([spawned.subagent_id], 5000, a.signal));
    expect(own.results[0].status).toBe("done");
  });
});
