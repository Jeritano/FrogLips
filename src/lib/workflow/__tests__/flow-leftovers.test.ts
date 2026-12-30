// What a Flow run started stops when the run ends, whoever started it and
// however it ends: background tasks and the browser tool's page. Runs the real
// agent loop.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkflowCard, WorkflowGraph } from "../../../types";

const m = vi.hoisted(() => {
  let next = 0;
  const live = new Set<string>();
  return {
    live,
    /** Tasks running when each model request was made. */
    seen: [] as string[][],
    taskCreate: vi.fn(async (command: string) => {
      const id = `task_${++next}`;
      live.add(id);
      return { id, command, status: "running", created_at: 1 };
    }),
    taskCancel: vi.fn(async (id: string) => void live.delete(id)),
    navigate: vi.fn(async (url: string) => ({ status: 200, title: "t", url, screenshot_base64: "" })),
    browserClose: vi.fn(async () => ({ ok: true })),
  };
});

vi.mock("../../tauri-api", async () => ({
  api: {
    ...(await import("./run-env-mock")).RUN_ENV_API,
    agentRunBegin: async () => ({ token: "t", workspace_root: "/proj", unavailable: null }),
    agentWorkspaceStatus: async () => ({ workspace_root: "/proj", unavailable: null }),
    ollamaListenerCheck: async () => undefined,
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    taskCreate: m.taskCreate,
    taskCancel: m.taskCancel,
    agentBrowserNavigate: m.navigate,
    agentBrowserClose: m.browserClose,
    agentClassifyShell: async () => "normal",
    agentCancelShell: async () => {},
    agentSessionMetricsRecord: async () => undefined,
    claudeSkillList: async () => [],
    mcpListServers: async () => [],
    workflowRunRecord: async () => 1,
  },
}));

import { runWorkflow, type RunWorkflowOptions } from "../runner";
import { runAgentLoop } from "../../agent-loop";

const say = (content: string, calls: { name: string; arguments: object }[] = []) => ({
  message: {
    content,
    ...(calls.length
      ? { tool_calls: calls.map((c, i) => ({ id: `c${i}`, type: "function", function: c })) }
      : {}),
  },
  prompt_eval_count: 1,
  eval_count: 1,
});
const serve = { name: "task_create", arguments: { command: "npm run dev" } };

/** Answers the model's requests in order; an Error fails the request. */
function model(...turns: (object | Error | (() => object))[]) {
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      m.seen.push([...m.live]);
      const t = turns[i++] ?? say("done");
      const turn = typeof t === "function" ? t() : t;
      if (turn instanceof Error) throw turn;
      return new Response(JSON.stringify(turn), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: `Card ${id}`,
    preset: null,
    prompt: "start the server at https://a.test/",
    tools: ["task_create", "browser_navigate", "spawn_subagent"],
    schedule: null,
    backend: null,
    armedWorkspace: "/proj",
    unattended: true,
    egressAck: true,
    x: 0,
    y: 0,
    ...over,
  } as WorkflowCard;
}
const flow = (...cards: WorkflowCard[]): WorkflowGraph => ({
  cards,
  edges: cards.slice(1).map((c, i) => ({ from: cards[i].id, to: c.id })),
});

/** Started by hand: someone is there to ask. */
const byHand = (over: Partial<RunWorkflowOptions> = {}): RunWorkflowOptions => ({
  model: "local-llama",
  askPerson: async () => ({ approve: true, reason: "user_allow" }),
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  m.live.clear();
  m.seen.length = 0;
  for (const f of [m.taskCreate, m.taskCancel, m.navigate, m.browserClose]) f.mockClear();
});

describe("what a Flow run started", () => {
  it("stops when a run started by hand ends, and is there for its later cards", async () => {
    model(say("", [serve]), say("up"), say("tested"));
    const r = await runWorkflow(flow(card("a"), card("b")), {}, byHand());
    expect(r.status).toBe("ok");
    expect(m.taskCreate).toHaveBeenCalledTimes(1);
    expect(m.seen[2]).toHaveLength(1);
    expect([...m.live]).toEqual([]);
  });

  it("stops when a scheduled run ends", async () => {
    model(say("", [serve]), say("up"));
    await runWorkflow(flow(card("a")), {}, { model: "local-llama" });
    expect(m.taskCreate).toHaveBeenCalledTimes(1);
    expect([...m.live]).toEqual([]);
  });

  it("stops with a helper's as well", async () => {
    model(
      say("", [{ name: "spawn_subagent", arguments: { prompt: "start it" } }]),
      say("", [serve]),
      say("helper done"),
      say("up"),
    );
    await runWorkflow(flow(card("a")), {}, byHand());
    expect(m.taskCreate).toHaveBeenCalledTimes(1);
    expect(m.seen[3]).toHaveLength(1);
    expect([...m.live]).toEqual([]);
  });

  it("stops when a card fails", async () => {
    model(say("", [serve]), new Error("boom"), new Error("boom"), new Error("boom"), new Error("boom"), new Error("boom"));
    const r = await runWorkflow(flow(card("a")), {}, byHand());
    expect(r.status).toBe("failed");
    expect(m.taskCreate).toHaveBeenCalledTimes(1);
    expect([...m.live]).toEqual([]);
  }, 30_000);

  it("stops when the run is stopped, also while the task is only just starting", async () => {
    const stop = new AbortController();
    m.taskCreate.mockImplementationOnce(async (command: string) => {
      stop.abort();
      await new Promise((r) => setTimeout(r, 30));
      m.live.add("late");
      return { id: "late", command, status: "running", created_at: 1 };
    });
    model(say("", [serve]), say("up"));
    const r = await runWorkflow(flow(card("a")), {}, byHand({ signal: stop.signal }));
    expect(r.status).toBe("failed");
    await vi.waitFor(() => expect(m.taskCancel).toHaveBeenCalledWith("late"));
    expect([...m.live]).toEqual([]);
  });

  it("closes the page it opened after the last card, but not one a chat opened since", async () => {
    const open = { name: "browser_navigate", arguments: { url: "https://a.test/" } };
    let closedDuring = -1;
    model(say("", [open]), say("read"), () => {
      closedDuring = m.browserClose.mock.calls.length;
      return say("used");
    });
    await runWorkflow(flow(card("a"), card("b")), {}, byHand());
    expect(closedDuring).toBe(0);
    expect(m.browserClose).toHaveBeenCalledTimes(1);

    m.browserClose.mockClear();
    model(say("", [open]), say("looking"));
    await runAgentLoop({
      model: "local-llama",
      messages: [{ conversation_id: 7, role: "user", content: "open https://a.test/" }],
      conversationId: 7,
      workspaceRoot: "/proj",
      onUpdate: () => {},
      onStatusChange: () => {},
      requestConfirmation: async () => ({ approve: true, reason: "user_allow" }),
      signal: new AbortController().signal,
      origin: { kind: "chat" },
    });
    model(say("nothing to open"));
    await runWorkflow(flow(card("a")), {}, byHand());
    expect(m.navigate).toHaveBeenCalledTimes(2);
    expect(m.browserClose).not.toHaveBeenCalled();
  });
});
