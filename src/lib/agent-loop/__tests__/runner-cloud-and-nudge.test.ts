import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";
import type { AgentMetrics } from "../types";

/**
 * Coverage for two paths that previously had only inline runtime logic and no
 * test:
 *
 *   1. H-A2 — `*:cloud` Ollama route: when the model returns >1 tool_call
 *      in a single turn we MUST execute only the first and inject a
 *      synthetic `[agent-loop] Cloud-route only executes ONE tool call` system
 *      reminder so the model reissues the rest. Without this gate the
 *      cloud gateway 400s the next request with the "object … can't find
 *      closing '}'" body shape error.
 *
 *   2. M-A4 — research-nudge: when an agent makes ≥ RESEARCH_NUDGE_THRESHOLD
 *      external research calls (`web_search`/`web_fetch`/`read_pdf`) without
 *      ever calling `write_file`/`edit_file`/`multi_edit`, the runner injects
 *      a one-time `STOP RESEARCHING` system reminder telling the model to
 *      ship the deliverable. Fires once per run.
 *
 * Both paths are driven through the assembled `runAgentLoop` so the test
 * exercises the real iteration counter, audit hooks and metrics. The Ollama
 * backend is faked via `vi.stubGlobal("fetch")` with a scripted response
 * sequence — the same approach `runner-integration.test.ts` already uses.
 */

const { auditMock, metricsMock, listDirMock, webSearchMock, readMock, writeMock } = vi.hoisted(
  () => ({
    readMock: vi.fn(async () => ({ content: "c", path: "/tmp/a", total_bytes: 1 })),
    writeMock: vi.fn(async () => ({ ok: true })),
    auditMock: vi.fn<(entry: Record<string, unknown>) => Promise<void>>(
      async () => undefined,
    ),
    metricsMock: vi.fn<(entry: Record<string, unknown>) => Promise<void>>(
      async () => undefined,
    ),
    listDirMock: vi.fn(async () => ({ entries: ["a.txt"], truncated: false })),
    webSearchMock: vi.fn(async () => ({
      results: [
        { title: "stub", url: "https://example.test/", snippet: "stub" },
      ],
    })),
  }),
);

vi.mock("../../tauri-api", () => {
  return {
    api: {
      // The program on Ollama's port passes the native check.
      ollamaListenerCheck: vi.fn(async () => undefined),
      agentListDir: listDirMock,
      agentReadFile: readMock,
      agentWriteFile: writeMock,
      agentEditFile: writeMock,
      ragListCorpora: vi.fn(async () => [{ name: "handbook" }]),
      agentWebSearch: webSearchMock,
      agentClassifyShell: vi.fn(async () => "normal"),
      agentClassifyApplescript: vi.fn(async () => "normal"),
      agentClassifyHttp: vi.fn(async () => "normal"),
      agentCancelShell: vi.fn(async () => {}),
      agentAuditRecord: auditMock,
      agentSessionMetricsRecord: metricsMock,
      // No proxy set: Ollama Cloud chats go ahead (see inference-gate.ts).
      ollamaServiceStatus: vi.fn(async () => ({ held: null, cloud_bypass: null })),
    },
  };
});

// The model here counts as one that may receive the user's documents.
vi.mock("../../cloud-sharing", async (original) => ({
  ...(await original<typeof import("../../cloud-sharing")>()),
  privateContextAllowedFor: () => ({ memories: true, documents: true }),
}));

import { runAgentLoop } from "../runner";
import { isToolStalling, looksLikeActionPreamble } from "../runner-helpers";
import type { AgentRunOptions } from "../types";

/** Ollama /api/chat reply carrying N parallel tool calls. */
function ollamaParallelToolCalls(
  calls: Array<{ id: string; name: string; args: object }>,
) {
  return {
    message: {
      content: "",
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.args },
      })),
    },
    prompt_eval_count: 7,
    eval_count: 3,
  };
}

/** Ollama /api/chat reply carrying a single tool call. */
function ollamaToolCall(id: string, name: string, args: object) {
  return ollamaParallelToolCalls([{ id, name, args }]);
}

/** Ollama /api/chat reply carrying final text. */
function ollamaFinal(text: string) {
  return { message: { content: text }, prompt_eval_count: 4, eval_count: 5 };
}

function scriptedFetch(responses: object[]) {
  let idx = 0;
  return vi.fn(async () => {
    const payload = responses[idx++] ?? ollamaFinal("done");
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function baseOpts(
  model: string,
  collected: Message[][],
  metrics: { last: AgentMetrics | null },
  extra: Partial<AgentRunOptions> = {},
): AgentRunOptions {
  return {
    model,
    messages: [{ conversation_id: 1, role: "user", content: "go" }],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: (m) => collected.push([...m]),
    onStatusChange: () => {},
    onMetrics: (m) => {
      metrics.last = { ...m };
    },
    // A person approves: requests to sites the user did not name (later
    // searches, once a result is in the run) need a real answer.
    requestConfirmation: async () => ({ approve: true, reason: "user_allow" }),
    signal: new AbortController().signal,
    ...extra,
  };
}

describe("runAgentLoop — cloud parallel-call drop (H-A2)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    auditMock.mockClear();
    metricsMock.mockClear();
    listDirMock.mockClear();
    webSearchMock.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("on *:cloud routes only the first of 3 parallel tool_calls runs", async () => {
    // Iteration 1: cloud model issues THREE parallel tool calls.
    // Iteration 2 (after the first tool result is fed back): model says done.
    const fetchMock = scriptedFetch([
      ollamaParallelToolCalls([
        { id: "tc-1", name: "list_dir", args: { path: "/tmp/one" } },
        { id: "tc-2", name: "list_dir", args: { path: "/tmp/two" } },
        { id: "tc-3", name: "list_dir", args: { path: "/tmp/three" } },
      ]),
      ollamaFinal("ok"),
    ]);
    vi.stubGlobal("fetch", fetchMock);

    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(
      baseOpts("test:cloud", collected, metrics),
    );

    expect(result).toBe("ok");
    // Only ONE list_dir actually ran. The other two were truncated by the
    // cloud-route gate; the model is expected to reissue them on a later turn.
    expect(listDirMock).toHaveBeenCalledTimes(1);
    expect(listDirMock).toHaveBeenCalledWith("/tmp/one");

    // The synthetic system reminder MUST appear in the final message array so
    // the next turn's prompt carries it.
    const finalMsgs = collected[collected.length - 1] ?? [];
    const reminder = finalMsgs.find(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("Cloud-route only executes ONE tool call"),
    );
    expect(reminder).toBeDefined();
    expect(reminder?.content).toContain("2 additional tool call(s)");
  });

  it("local (non-:cloud) routes execute all parallel tool_calls", async () => {
    const fetchMock = scriptedFetch([
      ollamaParallelToolCalls([
        { id: "tc-1", name: "list_dir", args: { path: "/tmp/one" } },
        { id: "tc-2", name: "list_dir", args: { path: "/tmp/two" } },
      ]),
      ollamaFinal("ok"),
    ]);
    vi.stubGlobal("fetch", fetchMock);

    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(
      baseOpts("local-llama", collected, metrics),
    );

    expect(result).toBe("ok");
    // Both calls ran — no drop on local backend.
    expect(listDirMock).toHaveBeenCalledTimes(2);
    // No cloud-route reminder injected.
    const finalMsgs = collected[collected.length - 1] ?? [];
    const reminder = finalMsgs.find(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("Cloud-route only executes ONE tool call"),
    );
    expect(reminder).toBeUndefined();
  });
});

describe("runAgentLoop — research-nudge (M-A4)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    auditMock.mockClear();
    metricsMock.mockClear();
    listDirMock.mockClear();
    webSearchMock.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("injects STOP RESEARCHING after 10 web_search calls + 0 writes", async () => {
    // 10 iterations of web_search, then a final text reply so the loop exits.
    // The nudge fires on the iteration where researchCallCount HITS the
    // threshold — after the 10th tool result, before the next LLM turn.
    const tenSearches = Array.from({ length: 10 }, (_, i) =>
      ollamaToolCall(`tc-${i}`, "web_search", { query: `q${i}` }),
    );
    const fetchMock = scriptedFetch([...tenSearches, ollamaFinal("done")]);
    vi.stubGlobal("fetch", fetchMock);

    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(
      baseOpts("local-llama", collected, metrics, {
        // Allowlist must include a writable tool so `canWriteFile` is true —
        // otherwise the runner silently skips the nudge (no point telling a
        // card without write capability to "write the file").
        toolAllowlist: ["web_search", "write_file"],
      }),
    );

    expect(result).toBe("done");
    expect(webSearchMock).toHaveBeenCalledTimes(10);

    // Verify the nudge landed in the final message snapshot.
    const finalMsgs = collected[collected.length - 1] ?? [];
    const nudges = finalMsgs.filter(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("STOP RESEARCHING"),
    );
    // Fires exactly once per run, regardless of how many subsequent turns
    // also satisfy the threshold.
    expect(nudges.length).toBe(1);
    expect(nudges[0].content).toContain("10 research calls");
  });

  it("does NOT inject the nudge when canWriteFile is false", async () => {
    // Same 10-search trace, but the allowlist has NO writable tool, so the
    // runner correctly skips the nudge — telling a research-only card to
    // commit a file would be nonsense.
    const tenSearches = Array.from({ length: 10 }, (_, i) =>
      ollamaToolCall(`tc-${i}`, "web_search", { query: `q${i}` }),
    );
    const fetchMock = scriptedFetch([...tenSearches, ollamaFinal("done")]);
    vi.stubGlobal("fetch", fetchMock);

    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(
      baseOpts("local-llama", collected, metrics, {
        toolAllowlist: ["web_search"],
      }),
    );

    expect(result).toBe("done");
    const finalMsgs = collected[collected.length - 1] ?? [];
    const nudges = finalMsgs.filter(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("STOP RESEARCHING"),
    );
    expect(nudges.length).toBe(0);
  });

  it("does NOT inject the nudge when fewer than 10 research calls have run", async () => {
    // Three searches + final reply — under threshold.
    const threeSearches = Array.from({ length: 3 }, (_, i) =>
      ollamaToolCall(`tc-${i}`, "web_search", { query: `q${i}` }),
    );
    const fetchMock = scriptedFetch([...threeSearches, ollamaFinal("done")]);
    vi.stubGlobal("fetch", fetchMock);

    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(
      baseOpts("local-llama", collected, metrics, {
        toolAllowlist: ["web_search", "write_file"],
      }),
    );

    expect(result).toBe("done");
    const finalMsgs = collected[collected.length - 1] ?? [];
    const nudges = finalMsgs.filter(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("STOP RESEARCHING"),
    );
    expect(nudges.length).toBe(0);
  });
});

describe("runAgentLoop — stuck and long runs", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    listDirMock.mockClear();
    readMock.mockClear();
    webSearchMock.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  const run = async (responses: object[], extra: Partial<AgentRunOptions> = {}) => {
    const fetchMock = scriptedFetch(responses);
    vi.stubGlobal("fetch", fetchMock);
    const collected: Message[][] = [];
    const metrics = { last: null as AgentMetrics | null };
    const result = await runAgentLoop(baseOpts("local-llama", collected, metrics, extra));
    return { result, fetchMock, last: collected[collected.length - 1] ?? [] };
  };

  it("stops a model that keeps repeating one read", async () => {
    const same = Array.from({ length: 30 }, (_, i) =>
      ollamaToolCall(`t${i}`, "list_dir", { path: "/tmp/x" }),
    );
    const { result, fetchMock } = await run(same);
    expect(result).toContain("[Stopped: no progress");
    expect(fetchMock.mock.calls.length).toBeLessThan(10);
  });

  it("gives a later, unrelated streak its own hint", async () => {
    const fail = (i: number) => ollamaToolCall(`f${i}`, "nope_tool", { n: i });
    const good = (i: number) => ollamaToolCall(`g${i}`, "list_dir", { path: `/tmp/${i}` });
    listDirMock.mockImplementation(async () => ({ entries: [], truncated: false }));
    const { result } = await run([
      ...[0, 1, 2, 3].map(fail),
      good(1),
      ...[4, 5, 6, 7].map(fail),
      ollamaFinal("report"),
    ]);
    expect(result).toBe("report");
  });

  it("reads a file again after changing it", async () => {
    const turns: object[] = [];
    for (let i = 0; i < 8; i++) {
      turns.push(ollamaToolCall(`r${i}`, "read_file", { path: "/tmp/a" }));
      turns.push(
        ollamaToolCall(`w${i}`, "write_file", { path: "/tmp/a", content: `v${i}` }),
      );
    }
    await run([...turns, ollamaFinal("done")]);
    expect(readMock).toHaveBeenCalledTimes(8);
  });

  it("does not tell a chat question to write a file", async () => {
    const searches = Array.from({ length: 10 }, (_, i) =>
      ollamaToolCall(`s${i}`, "web_search", { query: `q${i}` }),
    );
    const { last } = await run([...searches, ollamaFinal("answer")], {
      origin: { kind: "chat" },
      requestText: "what changed in the law this year?",
      toolAllowlist: ["web_search", "write_file"],
    });
    expect(last.some((m) => m.content.includes("STOP RESEARCHING"))).toBe(false);
  });

  it("names the knowledge corpora in the prompt", async () => {
    const { fetchMock } = await run([ollamaFinal("ok")]);
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as { body: string };
    expect(init.body).toContain("use one of these EXACT names as corpus_name): handbook");
  });

  it("leaves earlier chat answers out of the checkpoint", async () => {
    const saved: string[][] = [];
    await run([ollamaToolCall("t1", "list_dir", { path: "/tmp/x" }), ollamaFinal("new")], {
      messages: [
        { conversation_id: 1, role: "user", content: "one" },
        { conversation_id: 1, role: "assistant", content: "OLD ANSWER" },
        { conversation_id: 1, role: "user", content: "two" },
      ],
      onCheckpoint: (turns) => saved.push(turns.map((t) => t.content)),
    });
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[saved.length - 1]).toHaveLength(3);
    expect(saved.flat()).not.toContain("OLD ANSWER");
  });
});

describe("runner helpers", () => {
  it("judges a reply by its closing sentence", () => {
    expect(looksLikeActionPreamble("Let's look at how it works. The cache is keyed by path.")).toBe(false);
    expect(looksLikeActionPreamble("It is done. If you want, I'll add tests.")).toBe(false);
    expect(looksLikeActionPreamble("The bug is in foo.ts. I'll fix it now.")).toBe(true);
  });

  it("counts large pages of a file apart and small pieces together", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 10; i++) {
      expect(isToolStalling("read_file", { path: "/a", offset: i * 65536 }, counts).stalling).toBe(false);
    }
    let stalled = false;
    for (let i = 0; i < 10; i++) {
      stalled = isToolStalling("read_file", { path: "/b", offset: i * 100, limit: 100 }, counts).stalling;
    }
    expect(stalled).toBe(true);
  });
});
