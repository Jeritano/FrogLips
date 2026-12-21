import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowCard, WorkflowGraph } from "../../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  runWorkflow: vi.fn(async (..._args: unknown[]) => ({
    status: "ok",
    cards: [] as unknown[],
  })),
  status: vi.fn(async () => ({
    workspace_root: "/proj" as string | null,
    unavailable: null as string | null,
  })),
  notify: vi.fn(async () => undefined),
}));

vi.mock("../runner", () => ({ runWorkflow: h.runWorkflow }));
vi.mock("../../tauri-api", () => ({
  api: { agentWorkspaceStatus: h.status, agentShowNotification: h.notify },
}));

import { WorkflowRunProvider, useWorkflowRunControl } from "../run-context";

type Ctl = ReturnType<typeof useWorkflowRunControl>;
let ctl: Ctl;
function Probe() {
  ctl = useWorkflowRunControl();
  return null;
}

let container: HTMLDivElement;
let root: Root;
async function flush() {
  await act(async () => {
    // The start check loads the tool catalogue on demand.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await vi.dynamicImportSettled();
    }
  });
}

function card(over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id: "a",
    name: "A",
    preset: "general",
    prompt: "p",
    tools: [],
    schedule: null,
    backend: null,
    armedWorkspace: "/proj",
    x: 0,
    y: 0,
    ...over,
  };
}
const graphOf = (c: WorkflowCard): WorkflowGraph => ({ cards: [c], edges: [] });

beforeEach(async () => {
  h.runWorkflow.mockClear();
  h.notify.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <WorkflowRunProvider>
        <Probe />
      </WorkflowRunProvider>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("WorkflowRunProvider.start", () => {
  it("loads no model and runs nothing for a card that needs review", async () => {
    const preflight = vi.fn(async () => undefined);
    act(() => {
      ctl.start({
        workflowId: 1,
        graph: graphOf(card({ needsReview: true })),
        opts: { model: "m" },
        preflight,
      });
    });
    await flush();
    expect(preflight).not.toHaveBeenCalled();
    expect(h.runWorkflow).not.toHaveBeenCalled();
    expect(ctl.lastSummary?.errorBanner).toMatch(/needs review/);
    // The refused run does not block the next one.
    expect(ctl.runningWorkflowId).toBeNull();
  });

  it("refuses a scheduled run for another folder before loading a model", async () => {
    const preflight = vi.fn(async () => undefined);
    act(() => {
      ctl.start({
        workflowId: 2,
        graph: graphOf(card({ unattended: true, armedWorkspace: "/other" })),
        opts: { model: "m", scheduled: true },
        preflight,
        workflowName: "Nightly",
      });
    });
    await flush();
    expect(preflight).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it("checks first, then loads models, then runs with a question host", async () => {
    const order: string[] = [];
    const preflight = vi.fn(async () => {
      order.push("preflight");
    });
    h.runWorkflow.mockImplementationOnce(async () => {
      order.push("run");
      return { status: "ok", cards: [] };
    });
    act(() => {
      ctl.start({
        workflowId: 3,
        graph: graphOf(card()),
        opts: { model: "m" },
        preflight,
      });
    });
    await flush();
    expect(order).toEqual(["preflight", "run"]);
    const opts = (h.runWorkflow.mock.calls[0] as unknown[])[2] as {
      askToContinue?: unknown;
    };
    expect(typeof opts.askToContinue).toBe("function");
  });
});

describe("WorkflowRunProvider unmount", () => {
  it("stops a running flow when the provider goes away", async () => {
    let signal: AbortSignal | undefined;
    h.runWorkflow.mockImplementationOnce(async (...args: unknown[]) => {
      const o = args[2] as { signal: AbortSignal };
      signal = o.signal;
      await new Promise<void>((r) =>
        o.signal.addEventListener("abort", () => r(), { once: true }),
      );
      return { status: "failed", cards: [] };
    });
    act(() => {
      ctl.start({ workflowId: 9, graph: graphOf(card()), opts: { model: "m" } });
    });
    await flush();
    expect(signal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);
    // afterEach unmounts again; give it a fresh tree.
    root = createRoot(container);
  });
});

describe("WorkflowRunProvider.askToContinue", () => {
  const ask = (signal = new AbortController().signal) =>
    ctl.askToContinue({
      cardName: "Scope",
      question: "Do you own it?",
      report: "scope: example.com",
      signal,
    });

  it("shows the question over any view and resolves true only on Yes", async () => {
    let answer: boolean | undefined;
    act(() => {
      void ask().then((v) => (answer = v));
    });
    await flush();
    expect(document.body.textContent).toContain("Do you own it?");
    expect(document.body.textContent).toContain("scope: example.com");
    act(() => {
      document
        .querySelector<HTMLButtonElement>("[data-testid=flow-continue-yes]")!
        .click();
    });
    await flush();
    expect(answer).toBe(true);
    expect(document.querySelector("[data-testid=flow-continue-dialog]")).toBeNull();
  });

  it("No and a stopped run both count as no", async () => {
    let first: boolean | undefined;
    act(() => {
      void ask().then((v) => (first = v));
    });
    await flush();
    act(() => {
      document
        .querySelector<HTMLButtonElement>("[data-testid=flow-continue-no]")!
        .click();
    });
    await flush();
    expect(first).toBe(false);

    const ac = new AbortController();
    let second: boolean | undefined;
    act(() => {
      void ask(ac.signal).then((v) => (second = v));
    });
    await flush();
    act(() => ac.abort());
    await flush();
    expect(second).toBe(false);
    expect(document.querySelector("[data-testid=flow-continue-dialog]")).toBeNull();
  });
});

describe("WorkflowRunProvider.askPerson", () => {
  it("is handed to runs the person started, never to scheduled runs", async () => {
    act(() => {
      ctl.start({ workflowId: 11, graph: graphOf(card()), opts: { model: "m" } });
    });
    await flush();
    const manual = (h.runWorkflow.mock.calls[0] as unknown[])[2] as { askPerson?: unknown };
    expect(manual.askPerson).toBe(ctl.askPerson);

    act(() => {
      ctl.start({
        workflowId: 12,
        graph: graphOf(card({ unattended: true, tools: ["read_file", "remember"] })),
        opts: { model: "m", scheduled: true },
      });
    });
    await flush();
    const scheduled = (h.runWorkflow.mock.calls[1] as unknown[])[2] as { askPerson?: unknown };
    expect("askPerson" in scheduled).toBe(false);
  });

  it("shows the call over any view without run-wide choices, and allows it only on a click", async () => {
    vi.useFakeTimers();
    try {
      let answer: unknown;
      act(() => {
        void ctl
          .askPerson("remember", { content: "a fact" }, "privileged", {
            origin: { kind: "flow", label: "Notes" },
          })
          .then((d) => (answer = d));
      });
      const modal = document.querySelector("[data-testid=agent-confirm-modal]");
      expect(modal).not.toBeNull();
      expect(modal!.textContent).toContain("a fact");
      expect(document.querySelector("[data-testid=agent-confirm-trust-run]")).toBeNull();
      const allow = document.querySelector<HTMLButtonElement>("[data-testid=agent-confirm-allow]")!;
      expect(allow.disabled).toBe(true);
      act(() => void vi.advanceTimersByTime(1000));
      expect(allow.disabled).toBe(false);
      await act(async () => allow.click());
      expect(answer).toMatchObject({ approve: true, reason: "user_allow" });
      expect(document.querySelector("[data-testid=agent-confirm-modal]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a stopped run, or no answer in time, as no", async () => {
    vi.useFakeTimers();
    try {
      const ac = new AbortController();
      let stopped: unknown;
      act(() => {
        void ctl
          .askPerson("clipboard_set", { text: "x" }, "privileged", { signal: ac.signal })
          .then((d) => (stopped = d));
      });
      await act(async () => ac.abort());
      expect(stopped).toMatchObject({ approve: false, reason: "aborted" });
      expect(document.querySelector("[data-testid=agent-confirm-modal]")).toBeNull();

      let late: unknown;
      act(() => {
        void ctl.askPerson("clipboard_set", { text: "y" }, "privileged").then((d) => (late = d));
      });
      expect(document.querySelector("[data-testid=agent-confirm-modal]")).not.toBeNull();
      await act(async () => void vi.advanceTimersByTime(600_000));
      expect(late).toMatchObject({ approve: false, reason: "needs_person" });
      expect(document.querySelector("[data-testid=agent-confirm-modal]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
