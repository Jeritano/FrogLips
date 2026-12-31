import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// AgentToolbar's undo button hits the agent-undo IPC on mount; stub the two
// calls it uses so the component renders without a Tauri runtime.
const { agentListUndoMock, agentUndoLastMock } = vi.hoisted(() => ({
  agentListUndoMock: vi.fn(
    async () =>
      [] as { id: number; path: string; kind: string; moved_from?: string }[],
  ),
  agentUndoLastMock: vi.fn(async (): Promise<unknown> => undefined),
}));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    agentListUndo: agentListUndoMock,
    agentUndoLast: agentUndoLastMock,
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { AgentToolbar } from "../AgentToolbar";
import type { AgentSettings } from "../../hooks/useAgentSettings";
import type { AgentMetrics, AgentStatus } from "../../lib/agent-loop";
import type { Message } from "../../types";

const agentStub: AgentSettings = {
  allowlist: [],
  resetAllowlist: () => {},
  toggleAllowed: () => {},
  dryRun: false,
  testBeforeDone: true,
        setTestBeforeDone: () => {},
        setDryRun: () => {},
  approveAllShell: false,
  setApproveAllShell: () => {},
  approveAllWrite: false,
  setApproveAllWrite: () => {},
  approvedShellPrefixes: [],
  setApprovedShellPrefixes: () => {},
  presets: [
    {
      id: "default",
      name: "Default",
      description: "",
      allowedTools: [],
      builtIn: true,
    },
  ],
  reloadPresets: () => {},
  activePresetId: "default",
  activePreset: undefined,
  selectPreset: () => {},
};

type ToolbarProps = Parameters<typeof AgentToolbar>[0];

function makeProps(over: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    conversation: null,
    messages: [],
    agent: agentStub,
    agentMode: true,
    agentAvailable: true,
    agentStatus: "idle" as AgentStatus,
    agentMetrics: null,
    activeModel: null,
    isWorking: false,
    workspaceRoot: null,
    projectPolicy: null,
    convParams: {
      temperature: null,
      top_p: null,
      max_tokens: null,
      system_prompt: null,
    },
    showParamsPanel: false,
    showAgentSettings: false,
    showExportMenu: false,
    onToggleAgent: () => {},
    onToggleParams: () => {},
    onToggleAgentSettings: () => {},
    onToggleToolHistory: () => {},
    onToggleExportMenu: () => {},
    onCloseExportMenu: () => {},
    ...over,
  };
}

/** Assistant turn carrying tool calls — what the runner pushes via onUpdate
 *  right before flipping status to "tool". */
function asstWithCalls(...names: string[]): Message {
  return {
    conversation_id: 1,
    role: "assistant",
    content: "",
    tool_calls: names.map((n, i) => ({
      id: `c${i}`,
      type: "function" as const,
      function: { name: n, arguments: {} },
    })),
  };
}

/** Settled tool result row appended after each call finishes. */
function toolResult(name: string, id: string): Message {
  return {
    conversation_id: 1,
    role: "tool",
    content: '{"ok":true}',
    tool_call_id: id,
    tool_name: name,
  };
}

function makeMetrics(over: Partial<AgentMetrics> = {}): AgentMetrics {
  return {
    iterations: 3,
    toolCalls: 7,
    totalToolMs: 1200,
    totalLlmMs: 3400,
    retries: 0,
    promptTokens: 100,
    completionTokens: 50,
    toolStats: {
      read_file: { count: 5, totalMs: 800, errors: 0 },
      run_shell: { count: 2, totalMs: 400, errors: 1 },
    },
    ...over,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface Harness {
  container: HTMLElement;
  root: Root;
  rerender: (props: ToolbarProps) => Promise<void>;
}

async function mount(props: ToolbarProps): Promise<Harness> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<AgentToolbar {...props} />);
  });
  await flush();
  return {
    container,
    root,
    rerender: async (p) => {
      await act(async () => {
        root.render(<AgentToolbar {...p} />);
      });
      await flush();
    },
  };
}

function pill(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-testid="agent-run-pill"]');
}

describe("AgentToolbar run-status pill", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    agentListUndoMock.mockClear();
    // Coach hint dismissal — keep the toolbar quiet in tests. (When the
    // environment has no localStorage the component defaults to "seen".)
    globalThis.localStorage?.setItem("agent.coachSeen", "true");
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("renders no pill while idle", async () => {
    const { container } = await mount(makeProps({ agentStatus: "idle" }));
    expect(pill(container)).toBeNull();
  });

  it("shows the executing tool name, iter N and a 00:00 clock", async () => {
    const { container } = await mount(
      makeProps({
        agentStatus: "tool",
        agentMetrics: makeMetrics(),
        messages: [asstWithCalls("read_file", "run_shell")],
      }),
    );
    const el = pill(container);
    expect(el).not.toBeNull();
    expect(el!.textContent).toContain("read_file");
    expect(el!.textContent).toContain("iter 3 ·");
    expect(el!.textContent).not.toContain("/40");
    expect(el!.textContent).toContain("00:00");
  });

  it("advances to the next call once a tool result settles", async () => {
    const props = makeProps({
      agentStatus: "tool",
      agentMetrics: makeMetrics(),
      messages: [asstWithCalls("read_file", "run_shell")],
    });
    const h = await mount(props);
    await h.rerender({
      ...props,
      messages: [
        asstWithCalls("read_file", "run_shell"),
        toolResult("read_file", "c0"),
      ],
    });
    expect(pill(h.container)!.textContent).toContain("run_shell");
  });

  it("falls back to 'Running tool…' when no tool-call turn is in the tail", async () => {
    const { container } = await mount(
      makeProps({ agentStatus: "tool", messages: [] }),
    );
    expect(pill(container)!.textContent).toContain("Running tool…");
    // No metrics yet → no iter segment.
    expect(pill(container)!.textContent).not.toContain("iter");
  });

  it("shows 'Thinking…' between tool turns", async () => {
    const { container } = await mount(
      makeProps({
        agentStatus: "thinking",
        agentMetrics: makeMetrics({ iterations: 12 }),
      }),
    );
    expect(pill(container)!.textContent).toContain("Thinking…");
    expect(pill(container)!.textContent).toContain("iter 12 ·");
  });

  it("ticks the elapsed clock once a second and freezes it on done", async () => {
    const props = makeProps({
      agentStatus: "tool",
      agentMetrics: makeMetrics(),
      messages: [asstWithCalls("read_file")],
    });
    const h = await mount(props);
    await act(async () => {
      vi.advanceTimersByTime(65_000);
    });
    expect(pill(h.container)!.textContent).toContain("01:05");

    // Run ends — interval is cleaned up, clock stops advancing.
    await h.rerender({ ...props, agentStatus: "done" });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(pill(h.container)!.textContent).toContain("Done");
    expect(pill(h.container)!.textContent).toContain("01:05");
  });

  it("lists per-tool call counts in the hover tooltip, busiest first", async () => {
    const { container } = await mount(
      makeProps({
        agentStatus: "tool",
        agentMetrics: makeMetrics(),
        messages: [asstWithCalls("read_file")],
      }),
    );
    const title = pill(container)!.getAttribute("title") ?? "";
    expect(title).toContain("Tool calls this run:");
    expect(title).toContain("read_file ×5");
    expect(title).toContain("run_shell ×2 (1 err)");
    expect(title.indexOf("read_file")).toBeLessThan(title.indexOf("run_shell"));
  });

  it("shows a placeholder tooltip before the first tool call lands", async () => {
    const { container } = await mount(
      makeProps({
        agentStatus: "thinking",
        agentMetrics: makeMetrics({ toolStats: {} }),
      }),
    );
    expect(pill(container)!.getAttribute("title")).toBe(
      "No tool calls yet this run",
    );
  });
});

describe("AgentToolbar undo button", () => {
  beforeEach(() => {
    agentListUndoMock.mockReset();
    agentUndoLastMock.mockReset();
    agentListUndoMock.mockResolvedValue([
      { id: 41, path: "/work/proj", kind: "delete_path" },
    ]);
    globalThis.localStorage?.setItem("agent.coachSeen", "true");
  });

  it("reverts only the entry it names, and says where a move goes back to", async () => {
    agentListUndoMock.mockResolvedValue([
      { id: 9, path: "/work/b.txt", kind: "move_path", moved_from: "/work/a.txt" },
    ]);
    agentUndoLastMock.mockResolvedValue({ path: "/work/b.txt" });
    const { container } = await mount(makeProps());
    const btn = container.querySelector(
      '[data-testid="agent-undo-btn"]',
    ) as HTMLElement;
    expect(btn.getAttribute("title")).toBe(
      "Revert move_path (move /work/b.txt back to /work/a.txt)",
    );
    await clickTwice(container);
    expect(agentUndoLastMock).toHaveBeenCalledWith(9);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  async function clickTwice(container: HTMLElement): Promise<HTMLElement> {
    const btn = () =>
      container.querySelector('[data-testid="agent-undo-btn"]') as HTMLElement;
    await act(async () => btn().click());
    await act(async () => btn().click());
    await flush();
    await flush();
    return btn();
  }

  const failureText = (container: HTMLElement) =>
    container.querySelector('[data-testid="agent-undo-failure"]')
      ?.textContent ?? null;

  it("says why an undo did not happen", async () => {
    agentUndoLastMock.mockRejectedValue(
      "undo refused: /work/proj exists again; move it away first; the snapshot is kept, so undo can be tried again",
    );
    const { container } = await mount(makeProps());
    await clickTwice(container);
    expect(agentUndoLastMock).toHaveBeenCalledTimes(1);
    expect(failureText(container)).toContain("Undo did not happen");
    expect(failureText(container)).toContain("exists again");
  });

  it("keeps the reason in view when the refused entry was the last one", async () => {
    const { container } = await mount(makeProps());
    // The refused entry is gone from the list once the undo has been tried.
    agentUndoLastMock.mockImplementation(async () => {
      agentListUndoMock.mockResolvedValue([]);
      throw "undo refused: parent directory of /work/proj changed since snapshot; the snapshot was dropped";
    });
    await clickTwice(container);
    expect(
      container.querySelector('[data-testid="agent-undo-btn"]'),
    ).toBeNull();
    expect(failureText(container)).toContain("snapshot was dropped");
    const dismiss = container.querySelector(
      '[data-testid="agent-undo-failure"] button',
    ) as HTMLElement;
    await act(async () => dismiss.click());
    expect(failureText(container)).toBeNull();
  });

  it("says what an undo done in part could not do", async () => {
    agentUndoLastMock.mockResolvedValue({
      path: "/work/b.txt",
      note: "the entry moved to /work/b.txt is gone, so it was not moved back to /work/a.txt; what the move replaced is back",
    });
    const { container } = await mount(makeProps());
    await clickTwice(container);
    const note = container.querySelector('[data-testid="agent-undo-partly"]');
    expect(note?.textContent).toContain("Undo done in part");
    expect(note?.textContent).toContain("is gone");
    expect(failureText(container)).toBeNull();
  });

  it("shows the next entry after an undo that worked", async () => {
    const { container } = await mount(makeProps());
    agentUndoLastMock.mockImplementation(async () => {
      agentListUndoMock.mockResolvedValue([]);
      return { path: "/work/proj" };
    });
    await clickTwice(container);
    expect(agentUndoLastMock).toHaveBeenCalledTimes(1);
    const labels = Array.from(container.querySelectorAll("button")).map(
      (b) => b.textContent ?? "",
    );
    expect(labels.some((l) => l.includes("Undo (none)"))).toBe(true);
    expect(container.querySelector('[data-testid="agent-undo-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-undo-partly"]')).toBeNull();
  });
});

describe("AgentToolbar undo after a newer change", () => {
  it("does not arm for a file the button was not naming", async () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    const root = createRoot(box);
    agentUndoLastMock.mockClear();
    agentListUndoMock.mockResolvedValue([{ id: 1, path: "/w/a.txt", kind: "write" }]);
    await act(async () => root.render(<AgentToolbar {...makeProps()} />));
    const btn = () =>
      box.querySelector('[data-testid="agent-undo-btn"]') as HTMLButtonElement;
    expect(btn().textContent).toContain("a.txt");
    agentListUndoMock.mockResolvedValue([{ id: 2, path: "/w/b.txt", kind: "write" }]);
    await act(async () => btn().click());
    expect(btn().textContent).toContain("Undo b.txt");
    await act(async () => btn().click());
    expect(btn().textContent).toContain("Click again");
    expect(agentUndoLastMock).not.toHaveBeenCalled();

    // A run moving on re-reads the list without waiting for the timer.
    agentListUndoMock.mockResolvedValue([{ id: 3, path: "/w/c.txt", kind: "write" }]);
    await act(async () =>
      root.render(
        <AgentToolbar {...makeProps({ agentStatus: "done" as AgentStatus })} />,
      ),
    );
    expect(btn().textContent).toContain("Undo c.txt");
    agentListUndoMock.mockResolvedValue([]);
    await act(async () => root.unmount());
    box.remove();
  });
});
