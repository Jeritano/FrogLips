import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Capture the Tauri listener the hook registers so we can replay a
// `workflow-trigger` event, and spy on the run-control `start`. Hoisted so the
// vi.mock factories below close over the same instances.
const h = vi.hoisted(() => ({
  handlers: {} as Record<string, (e: { payload: unknown }) => void>,
  start: vi.fn(
    (_args: {
      workflowId: number;
      opts: { scheduled?: boolean; startCardId?: string };
    }) => true,
  ),
  workflowGet: vi.fn(),
  taken: vi.fn(async (_id: number, _card: string, _at: number) => undefined),
  startServer: vi.fn(async () => undefined),
  workspaceStatus: vi.fn(async () => ({
    workspace_root: "/proj" as string | null,
    unavailable: null as string | null,
  })),
  notify: vi.fn(async () => undefined),
  parseWorkflow: vi.fn(),
  resolveLinearOrder: vi.fn(),
  runningWorkflowId: null as number | null,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (name: string, fn: (e: { payload: unknown }) => void) => {
      h.handlers[name] = fn;
      return () => {
        delete h.handlers[name];
      };
    },
  ),
}));
vi.mock("../../tauri-api", () => ({
  api: {
    workflowGet: h.workflowGet,
    workflowTriggerTaken: h.taken,
    startServer: h.startServer,
    agentWorkspaceStatus: h.workspaceStatus,
    agentShowNotification: h.notify,
  },
}));
vi.mock("../run-context", () => ({
  useWorkflowRunControl: () => ({
    runningWorkflowId: h.runningWorkflowId,
    start: h.start,
    lastSummary: null,
    stop: vi.fn(),
    stopCard: vi.fn(),
    clearSummary: vi.fn(),
  }),
}));
vi.mock("../graph", () => ({ resolveLinearOrder: h.resolveLinearOrder }));
vi.mock("../../../types", async (orig) => ({
  ...(await orig<typeof import("../../../types")>()),
  parseWorkflow: h.parseWorkflow,
}));

import { ScheduledWorkflowRunner } from "../use-scheduled-run";

const STATUS = { model: "llama", backend: "ollama", running: true } as never;

function card(over: Record<string, unknown> = {}) {
  return {
    id: "c1",
    name: "Brief",
    model: "llama",
    backend: "ollama",
    needsReview: false,
    unattended: true,
    armedWorkspace: "/proj",
    tools: ["run_shell"],
    egressAck: true,
    ...over,
  };
}

function seed(cards: ReturnType<typeof card>[]) {
  h.workflowGet.mockResolvedValue({ id: 1, name: "Test", graph_json: "{}" });
  h.parseWorkflow.mockReturnValue({
    id: 1,
    name: "Test",
    graph: { cards, edges: [] },
    created_at: 0,
    updated_at: 0,
  });
  h.resolveLinearOrder.mockReturnValue(cards);
}

let container: HTMLDivElement;
let root: Root;

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<ScheduledWorkflowRunner status={STATUS} />);
    // flush the effect that registers the listener (listen() is async)
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function fireTrigger(fired_at = 100) {
  await act(async () => {
    h.handlers["workflow-trigger"]?.({
      payload: { workflow_id: 1, card_id: "c1", fired_at },
    });
  });
  await settle();
}

/** Lets the handler finish: workflowGet → checks → start. The start check loads
 *  the tool catalogue on demand. */
async function settle() {
  await act(async () => {
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await vi.dynamicImportSettled();
    }
  });
}

describe("ScheduledWorkflowRunner (app-level workflow-trigger listener)", () => {
  beforeEach(() => {
    for (const k of Object.keys(h.handlers)) delete h.handlers[k];
    h.start.mockClear();
    h.taken.mockClear();
    h.workflowGet.mockReset();
    h.parseWorkflow.mockReset();
    h.resolveLinearOrder.mockReset();
    h.runningWorkflowId = null;
    h.notify.mockClear();
    h.startServer.mockClear();
    h.workspaceStatus.mockResolvedValue({
      workspace_root: "/proj",
      unavailable: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("registers the workflow-trigger listener at app scope", async () => {
    await mount();
    expect(h.handlers["workflow-trigger"]).toBeDefined();
  });

  it("starts a scheduled run when a due flow fires (any view open)", async () => {
    seed([card()]);
    await mount();
    await fireTrigger();
    expect(h.start).toHaveBeenCalledTimes(1);
    const arg = h.start.mock.calls[0]?.[0];
    expect(arg?.workflowId).toBe(1);
    expect(arg?.opts.scheduled).toBe(true);
    expect(arg?.opts.startCardId).toBe("c1");
  });

  it("refuses to auto-run an unreviewed (un-armed) flow", async () => {
    seed([card({ needsReview: true })]);
    await mount();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("starts a flow that came due during another run once that run ends", async () => {
    h.runningWorkflowId = 7;
    seed([card()]);
    await mount();
    await fireTrigger();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
    h.runningWorkflowId = null;
    await act(async () => {
      root.render(<ScheduledWorkflowRunner status={STATUS} />);
    });
    await settle();
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it("tells the scheduler when the run starts, not while it waits", async () => {
    h.runningWorkflowId = 7;
    seed([card()]);
    await mount();
    await fireTrigger(100);
    await fireTrigger(130);
    expect(h.taken).not.toHaveBeenCalled();
    h.runningWorkflowId = null;
    await act(async () => {
      root.render(<ScheduledWorkflowRunner status={STATUS} />);
    });
    await settle();
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.taken.mock.calls).toEqual([[1, "c1", 130]]);
  });

  it("starts a trigger that is sent again only once", async () => {
    seed([card()]);
    await mount();
    await fireTrigger(100);
    await fireTrigger(100);
    expect(h.start).toHaveBeenCalledTimes(1);
    await fireTrigger(4000);
    expect(h.start).toHaveBeenCalledTimes(2);
  });

  it("tells the scheduler about a run it refused", async () => {
    seed([card({ needsReview: true })]);
    await mount();
    await fireTrigger(100);
    expect(h.taken.mock.calls).toEqual([[1, "c1", 100]]);
  });

  it("refuses a card approved for another folder, and says so once", async () => {
    seed([card({ armedWorkspace: "/other" })]);
    await mount();
    await fireTrigger(100);
    await fireTrigger(200);
    expect(h.start).not.toHaveBeenCalled();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(String(h.notify.mock.calls[0])).toContain("/other");
  });

  it("refuses an auto-approved shell card that may not reach any site, and says why", async () => {
    seed([card({ egressAck: undefined })]);
    await mount();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(String(h.notify.mock.calls[0])).toContain("any site");
  });

  it("refuses a card that was never approved for a folder", async () => {
    seed([card({ armedWorkspace: null })]);
    await mount();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("refuses while the chosen folder is unavailable", async () => {
    h.workspaceStatus.mockResolvedValue({
      workspace_root: null,
      unavailable: "/Volumes/Drive/proj",
    });
    seed([card({ armedWorkspace: "/Volumes/Drive/proj" })]);
    await mount();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("refuses a trigger for a card that is no longer in the flow", async () => {
    seed([card({ id: "other" })]);
    await mount();
    await fireTrigger();
    expect(h.start).not.toHaveBeenCalled();
  });
});
