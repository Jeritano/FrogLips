import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowCard, WorkflowGraph } from "../../../types";
import type { AgentRunOptions } from "../../agent-loop";

// Mocks mirror runner.test.ts so the runner drives its real code path with a
// stubbed agent loop.
const {
  runAgentLoopMock,
  workflowRunRecordMock,
  logDiagMock,
} = vi.hoisted(() => ({
  runAgentLoopMock: vi.fn<(opts: AgentRunOptions) => Promise<string | null>>(),
  workflowRunRecordMock: vi.fn<
    (id: number, status: string, json: string) => Promise<number>
  >(async () => 1),
  logDiagMock: vi.fn(),
}));

vi.mock("../../agent-loop", () => ({
  runAgentLoop: runAgentLoopMock,
}));

vi.mock("../../tauri-api", async () => ({
  api: {
    ...(await import("./run-env-mock")).RUN_ENV_API,
    workflowRunRecord: workflowRunRecordMock,
  },
}));

vi.mock("../../agent-presets", () => ({
  loadAllPresets: () => [
    { id: "general", name: "General", description: "", allowedTools: [] },
  ],
}));

// Spy on the diagnostics ring buffer so the scheduled-refusal path can be
// asserted without depending on localStorage. The runner imports `logDiag`
// from the same module.
vi.mock("../../diagnostics", () => ({
  logDiag: logDiagMock,
}));

import { runWorkflow } from "../runner";

function card(id: string, needsReview = false): WorkflowCard {
  return {
    id,
    name: `Card ${id}`,
    preset: "general",
    prompt: `prompt ${id}`,
    tools: [],
    schedule: null,
    // Approved for the folder the mocked run lease reports.
    armedWorkspace: "",
    backend: null,
    x: 0,
    y: 0,
    needsReview,
  };
}

beforeEach(() => {
  runAgentLoopMock.mockReset();
  workflowRunRecordMock.mockClear();
  workflowRunRecordMock.mockResolvedValue(1);
  logDiagMock.mockClear();
});

describe("needsReview gate — manual run", () => {
  it("refuses to run when a reachable card is unreviewed, naming it", async () => {
    runAgentLoopMock.mockResolvedValue("out");
    const graph: WorkflowGraph = {
      cards: [card("a"), card("b", true)],
      edges: [{ from: "a", to: "b" }],
    };

    await expect(runWorkflow(graph, {}, { model: "m" })).rejects.toThrow(
      /Card "Card b" needs review/,
    );

    // Fail-fast: NO card executed — not even the reviewed first card.
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("names every unreviewed card when more than one is unarmed", async () => {
    runAgentLoopMock.mockResolvedValue("out");
    const graph: WorkflowGraph = {
      cards: [card("a", true), card("b", true)],
      edges: [{ from: "a", to: "b" }],
    };

    await expect(runWorkflow(graph, {}, { model: "m" })).rejects.toThrow(
      /"Card a", "Card b"/,
    );
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("runs normally when every card is armed (needsReview all false)", async () => {
    runAgentLoopMock.mockResolvedValue("out");
    const graph: WorkflowGraph = {
      cards: [card("a"), card("b")],
      edges: [{ from: "a", to: "b" }],
    };

    const result = await runWorkflow(graph, {}, { model: "m" });

    expect(result.status).toBe("ok");
    expect(result.cards.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
  });
});

describe("needsReview gate — scheduled run", () => {
  const scheduled = (startCardId: string) => ({
    model: "m",
    scheduled: true,
    startCardId,
  });

  it("does not run an unreviewed flow", async () => {
    const graph: WorkflowGraph = {
      cards: [card("a", true), card("b")],
      edges: [{ from: "a", to: "b" }],
    };
    await expect(runWorkflow(graph, {}, scheduled("a"))).rejects.toThrow(
      /needs review/,
    );
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("ignores an unreviewed card UPSTREAM of the start card", async () => {
    // Only cards the run would execute (b onward) gate it.
    const graph: WorkflowGraph = {
      cards: [card("a", true), card("b")],
      edges: [{ from: "a", to: "b" }],
    };
    runAgentLoopMock.mockResolvedValue("out");
    const result = await runWorkflow(graph, {}, scheduled("b"));
    expect(result.status).toBe("ok");
    expect(result.cards.map((c) => c.status)).toEqual(["ok"]);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });
});
