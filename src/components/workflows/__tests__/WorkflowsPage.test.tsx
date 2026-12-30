import { StrictMode, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRunRecord } from "../../../lib/tauri-api";
import type {
  WorkflowHooks,
  WorkflowRunResult,
} from "../../../lib/workflow/runner";
import type {
  RawWorkflow,
  ServerStatus,
  WorkflowCard,
  WorkflowEdge,
  WorkflowGraph,
} from "../../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Saved flows, runs of the mocked runner, and how often the page drew. */
const h = vi.hoisted(() => ({
  flows: [] as unknown[],
  nextId: 100,
  runs: [] as unknown[],
  history: [] as unknown[],
  pageRenders: 0,
}));

vi.mock("../../../lib/tauri-api", () => ({
  api: {
    workflowList: vi.fn(),
    workflowSave: vi.fn(),
    workflowDelete: vi.fn(),
    workflowRunsList: vi.fn(),
    workflowSkillList: vi.fn(),
    agentClipboardSet: vi.fn(),
    agentWorkspaceStatus: vi.fn(),
    listAllModels: vi.fn(),
    appendDiagLog: vi.fn(async () => undefined),
    startServer: vi.fn(async () => undefined),
    ollamaListModels: vi.fn(async () => []),
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("../../../lib/workflow/runner", () => ({
  runWorkflow: vi.fn(),
}));

// The skills panel is drawn with the page, never with the run's text, so its
// draws count the page's.
vi.mock("../SkillsPanel", async (original) => {
  const real = await original<typeof import("../SkillsPanel")>();
  return {
    SkillsPanel: (props: Parameters<typeof real.SkillsPanel>[0]) => {
      h.pageRenders++;
      return real.SkillsPanel(props);
    },
  };
});

// The runtime's own `localStorage` is only partial; use an in-memory one.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
    clear: () => stored.clear(),
  },
});

import { api } from "../../../lib/tauri-api";
import { ANNOUNCE_EVENT } from "../../../lib/announce";
import { runWorkflow } from "../../../lib/workflow/runner";
import { WorkflowRunProvider } from "../../../lib/workflow/run-context";
import { FLOW_TEMPLATES } from "../../../lib/workflow/templates";
import { WorkflowsPage } from "../WorkflowsPage";

const DEMO_FLAG = "froglips.demoFlowSeeded";

interface StartedRun {
  graph: WorkflowGraph;
  hooks: WorkflowHooks;
  opts: Record<string, unknown> & { signal: AbortSignal };
  finish: (result: WorkflowRunResult) => void;
}
const runs = () => h.runs as StartedRun[];
const flows = () => h.flows as RawWorkflow[];

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: `Card ${id}`,
    preset: "general",
    prompt: `Do ${id}`,
    // A tool that needs no approval: nothing to ask before a run.
    tools: ["read_file"],
    schedule: null,
    backend: null,
    model: null,
    placed: true,
    x: 0,
    y: 0,
    ...over,
  };
}

function addFlow(
  id: number,
  name: string,
  cards: WorkflowCard[],
  edges: WorkflowEdge[] = cards
    .slice(1)
    .map((c, i) => ({ from: cards[i].id, to: c.id })),
) {
  flows().push({
    id,
    name,
    graph_json: JSON.stringify({ cards, edges }),
    created_at: 1,
    updated_at: 1,
  });
}

const READY: ServerStatus = {
  running: true,
  ready: true,
  model: "chat-model",
  backend: "ollama",
  host: "127.0.0.1",
  port: 1,
};

let slot: HTMLElement;
let host: HTMLElement;
let root: Root | null;
let announced: string[];
const onAnnounce = (e: Event) =>
  announced.push((e as CustomEvent<{ message: string }>).detail.message);

async function settle() {
  await act(async () => {
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await vi.dynamicImportSettled();
    }
  });
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function draw(
  status: ServerStatus | null = READY,
  wrap: (page: ReactNode) => ReactNode = (page) => page,
) {
  root ??= createRoot(host);
  await act(async () =>
    root!.render(
      wrap(
        <WorkflowRunProvider>
          <WorkflowsPage status={status} />
        </WorkflowRunProvider>,
      ),
    ),
  );
  await settle();
}

async function leavePage() {
  await act(async () => root!.unmount());
  root = null;
  await settle();
}

const byId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement>(sel: string) => [
  ...document.querySelectorAll<T>(sel),
];
const alertText = () => document.querySelector(".wf-error")?.textContent ?? null;

function button(label: string, within: ParentNode = document) {
  const found = [...within.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === label ||
      b.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found;
}

async function click(target: string | HTMLElement) {
  const el = typeof target === "string" ? button(target) : target;
  await act(async () => el.click());
  await settle();
}

async function type(el: HTMLElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const nameField = () =>
  document.querySelector<HTMLInputElement>(".wf-name-input")!;
const openFlow = (name: string) =>
  click(
    all<HTMLButtonElement>(".wf-list-open").find(
      (b) => b.querySelector(".wf-list-name")!.textContent === name,
    )!,
  );
const node = (name: string) =>
  all('[data-testid="wf-node"]').find(
    (n) => n.querySelector(".wf-node-name")!.textContent === name,
  )!;
const saves = () => vi.mocked(api.workflowSave).mock.calls;
const savedGraph = (id: number) =>
  JSON.parse(flows().find((f) => f.id === id)!.graph_json) as WorkflowGraph;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.clear();
  localStorage.setItem(DEMO_FLAG, "1");
  h.flows = [];
  h.nextId = 100;
  h.runs = [];
  h.history = [];
  h.pageRenders = 0;
  announced = [];
  window.addEventListener(ANNOUNCE_EVENT, onAnnounce);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Reduced motion: the card editor closes at once.
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: media.includes("reduce"),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

  vi.mocked(api.workflowList)
    .mockReset()
    .mockImplementation(async () => structuredClone(flows()));
  vi.mocked(api.workflowSave)
    .mockReset()
    .mockImplementation(async (id, name, graph_json) => {
      const had = flows().find((f) => f.id === id);
      if (had) Object.assign(had, { name, graph_json });
      else
        flows().push({
          id: ++h.nextId,
          name,
          graph_json,
          created_at: 1,
          updated_at: 1,
        });
      return id ?? h.nextId;
    });
  vi.mocked(api.workflowDelete)
    .mockReset()
    .mockImplementation(async (id) => {
      h.flows = flows().filter((f) => f.id !== id);
    });
  vi.mocked(api.workflowRunsList)
    .mockReset()
    .mockImplementation(async () => h.history as WorkflowRunRecord[]);
  vi.mocked(api.workflowSkillList).mockReset().mockResolvedValue([]);
  vi.mocked(api.agentClipboardSet).mockReset().mockResolvedValue(undefined);
  vi.mocked(api.agentWorkspaceStatus)
    .mockReset()
    .mockResolvedValue({ workspace_root: "/proj", unavailable: null });
  vi.mocked(api.listAllModels)
    .mockReset()
    .mockResolvedValue({ mlx: [], ollama: [] } as never);
  vi.mocked(runWorkflow)
    .mockReset()
    .mockImplementation(
      (graph, hooks, opts) =>
        new Promise<WorkflowRunResult>((resolve) => {
          runs().push({
            graph,
            hooks,
            opts: opts as unknown as StartedRun["opts"],
            finish: (result) => {
              hooks.onWorkflowDone?.(result);
              resolve(result);
            },
          });
        }),
    );

  slot = document.createElement("div");
  slot.id = "workflow-topbar-slot";
  host = document.createElement("div");
  document.body.append(slot, host);
  root = null;
});

afterEach(async () => {
  if (root) await leavePage();
  slot.remove();
  host.remove();
  window.removeEventListener(ANNOUNCE_EVENT, onAnnounce);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the list of flows", () => {
  it("says so when there are none", async () => {
    await draw();
    expect(document.body.textContent).toContain("No Flows yet");
  });

  it("lists each flow with its number of cards and opens the one clicked", async () => {
    addFlow(1, "Weekly report", [card("a")]);
    addFlow(2, "Triage", [card("b"), card("c")]);
    await draw();
    expect(all(".wf-list-open").map((b) => b.textContent)).toEqual([
      "Weekly report1 card",
      "Triage2 cards",
    ]);

    await openFlow("Triage");
    expect(nameField().value).toBe("Triage");
    expect(all(".wf-node-name").map((n) => n.textContent)).toEqual([
      "Card b",
      "Card c",
    ]);
    // Looking at a flow is not an edit.
    await wait(1000);
    expect(saves()).toEqual([]);
  });

  it("makes a new, empty flow and opens it", async () => {
    await draw();
    await click("+ New Flow");
    expect(saves()).toEqual([
      [null, "Untitled workflow", '{"cards":[],"edges":[]}'],
    ]);
    expect(nameField().value).toBe("Untitled workflow");
    expect(button("Run workflow").disabled).toBe(true);
    await wait(1000);
    expect(saves()).toHaveLength(1);
  });

  it("says why a new flow could not be made, until the message is clicked", async () => {
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    await draw();
    await click("+ New Flow");
    expect(alertText()).toBe("Failed to create workflow: disk full");
    expect(button("+ New Flow")).toBeTruthy();
    await click(document.querySelector<HTMLElement>(".wf-error")!);
    expect(alertText()).toBeNull();
  });

  it("saves a template as a flow of its own and opens it", async () => {
    const t = FLOW_TEMPLATES[0];
    await draw();
    await click(byId(`wf-template-${t.id}`)!);
    expect(flows().map((f) => f.name)).toEqual([t.name]);
    expect(nameField().value).toBe(t.name);
    expect(all('[data-testid="wf-node"]')).toHaveLength(t.graph.cards.length);
  });

  it("says why a template could not be used", async () => {
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    const t = FLOW_TEMPLATES[0];
    await draw();
    await click(byId(`wf-template-${t.id}`)!);
    expect(alertText()).toBe(`Failed to use template "${t.name}": disk full`);
  });

  it("deletes a flow on the second click only", async () => {
    addFlow(1, "Old", [card("a")]);
    addFlow(2, "Kept", [card("b")]);
    await draw();
    await click("Delete Old");
    expect(api.workflowDelete).not.toHaveBeenCalled();
    expect(button("Delete Old for good").textContent).toBe("Delete?");
    await click("Delete Old for good");
    expect(api.workflowDelete).toHaveBeenCalledExactlyOnceWith(1);
    expect(all(".wf-list-name").map((n) => n.textContent)).toEqual(["Kept"]);
  });

  it("forgets the first click of a delete after a few seconds", async () => {
    addFlow(1, "Old", [card("a")]);
    await draw();
    await click("Delete Old");
    await wait(4000);
    await click("Delete Old");
    expect(api.workflowDelete).not.toHaveBeenCalled();
  });

  it("says why a flow could not be deleted", async () => {
    vi.mocked(api.workflowDelete).mockRejectedValueOnce("locked");
    addFlow(1, "Old", [card("a")]);
    await draw();
    await click("Delete Old");
    await click("Delete Old for good");
    expect(alertText()).toBe("Failed to delete workflow: locked");
    expect(all(".wf-list-item")).toHaveLength(1);
  });
});

describe("work done once when the page opens", () => {
  it("adds one demo flow for a new user, and never again", async () => {
    localStorage.removeItem(DEMO_FLAG);
    await draw(READY, (page) => <StrictMode>{page}</StrictMode>);
    expect(flows()).toHaveLength(1);
    expect(flows()[0].name).toMatch(/^Demo — .+ \(try me\)$/);
    expect(all(".wf-list-item")).toHaveLength(1);

    h.flows = [];
    await leavePage();
    await draw();
    expect(flows()).toEqual([]);
  });

  it("adds no demo where the user already has flows", async () => {
    localStorage.removeItem(DEMO_FLAG);
    addFlow(1, "Mine", [card("a")]);
    await draw();
    expect(saves()).toEqual([]);
    expect(localStorage.getItem(DEMO_FLAG)).toBe("1");
  });

  it("tries the demo again next time when it could not be saved", async () => {
    localStorage.removeItem(DEMO_FLAG);
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    await draw();
    expect(localStorage.getItem(DEMO_FLAG)).toBeNull();
    expect(alertText()).toBeNull();
    await leavePage();
    await draw();
    expect(flows()).toHaveLength(1);
  });

  it("brings old copies of a template up to date, once", async () => {
    const source = FLOW_TEMPLATES.find((t) =>
      t.graph.cards.some((c) => c.nodeConfig?.verifyCmd),
    )!;
    const old = source.graph.cards.map((c) =>
      c.nodeConfig?.verifyCmd
        ? { ...c, nodeConfig: { ...c.nodeConfig, verifyCmd: "npm test" } }
        : c,
    );
    addFlow(1, "My copy", old, source.graph.edges);
    addFlow(2, "Mine", [card("a")]);
    await draw();
    expect(saves().map(([id, name]) => [id, name])).toEqual([[1, "My copy"]]);
    expect(savedGraph(1).cards.map((c) => c.nodeConfig?.verifyCmd)).toEqual(
      source.graph.cards.map((c) => c.nodeConfig?.verifyCmd),
    );

    await leavePage();
    await draw();
    expect(saves()).toHaveLength(1);
  });
});

describe("saving the open flow", () => {
  beforeEach(async () => {
    addFlow(1, "Report", [card("a"), card("b")]);
    addFlow(2, "Other", [card("c")]);
    await draw();
    await openFlow("Report");
  });

  it("saves a new name once, 600 ms after the last key", async () => {
    await type(nameField(), "Report 2");
    await wait(400);
    await type(nameField(), "Report 24");
    await wait(599);
    expect(saves()).toEqual([]);
    await wait(1);
    expect(saves()).toEqual([[1, "Report 24", expect.any(String)]]);
    expect(savedGraph(1).cards.map((c) => c.id)).toEqual(["a", "b"]);
    await wait(2000);
    expect(saves()).toHaveLength(1);

    await click("← Workflows");
    expect(saves()).toHaveLength(1);
    expect(all(".wf-list-name")[0].textContent).toBe("Report 24");
  });

  it("saves at once on leaving the page", async () => {
    await type(nameField(), "Left early");
    await leavePage();
    expect(saves()).toEqual([[1, "Left early", expect.any(String)]]);
  });

  it("saves at once on going back to the list", async () => {
    await type(nameField(), "Back early");
    await click("← Workflows");
    expect(saves()).toEqual([[1, "Back early", expect.any(String)]]);
    expect(all(".wf-list-name")[0].textContent).toBe("Back early");
    await wait(1000);
    expect(saves()).toHaveLength(1);
  });

  it("saves nothing when the edit is undone in time", async () => {
    await type(nameField(), "Oops");
    await wait(300);
    await type(nameField(), "Report");
    await wait(1000);
    await leavePage();
    expect(saves()).toEqual([]);
  });

  it("saves the undo of an edit that was already saved", async () => {
    await type(nameField(), "Oops");
    await wait(600);
    await type(nameField(), "Report");
    await wait(600);
    expect(saves().map(([, name]) => name)).toEqual(["Oops", "Report"]);
  });

  it("keeps the old name when the field is emptied", async () => {
    await type(nameField(), "  ");
    await wait(600);
    expect(flows()[0].name).toBe("Report");
  });

  it("says when a save fails, and saves again with the next change", async () => {
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    await type(nameField(), "Report 2");
    await wait(600);
    expect(alertText()).toBe("This flow could not be saved: disk full");
    await type(nameField(), "Report 3");
    await wait(600);
    expect(flows()[0].name).toBe("Report 3");
  });

  it("does not carry an edit, a message or an open panel into the next flow", async () => {
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    await click(byId("wf-open-history")!);
    await type(nameField(), "Report 2");
    await click("← Workflows");
    await openFlow("Other");
    expect(alertText()).toBeNull();
    expect(byId("run-history-panel")).toBeNull();
    expect(nameField().value).toBe("Other");
    await wait(1000);
    expect(saves()).toHaveLength(1);
    expect(savedGraph(2).cards.map((c) => c.id)).toEqual(["c"]);
  });

  it("deletes a card together with its connections", async () => {
    await click(button("Delete card", node("Card b")));
    expect(all(".wf-node-name").map((n) => n.textContent)).toEqual(["Card a"]);
    await wait(600);
    expect(savedGraph(1)).toEqual({
      cards: [expect.objectContaining({ id: "a" })],
      edges: [],
    });
  });
});

describe("the card editor", () => {
  beforeEach(async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
  });

  it("puts a new card on the canvas when it is saved, not before", async () => {
    await click(byId("wf-deck-top")!);
    const form = byId("wf-card-form")!;
    expect(all('[data-testid="wf-node"]')).toHaveLength(1);
    const name = form.querySelector<HTMLInputElement>("input")!;
    await type(name, "Scout");
    await click(button("Save", form));
    expect(byId("wf-card-form")).toBeNull();
    expect(node("Scout")).toBeTruthy();
    await wait(600);
    expect(savedGraph(1).cards.map((c) => [c.name, c.placed])).toEqual([
      ["Card a", true],
      ["Scout", true],
    ]);
  });

  it("changes a saved card in place, and drops the edit on Close", async () => {
    await click(button("Edit", node("Card a")));
    await type(byId("wf-card-form")!.querySelector("input")!, "Nope");
    await click(button("Close", byId("wf-card-form")!));
    expect(node("Card a")).toBeTruthy();

    await click(button("Edit", node("Card a")));
    await type(byId("wf-card-form")!.querySelector("input")!, "Writer");
    await click(button("Save", byId("wf-card-form")!));
    expect(all(".wf-node-name").map((n) => n.textContent)).toEqual(["Writer"]);
  });

  it("closes when its card is deleted", async () => {
    await click(button("Edit", node("Card a")));
    await click(button("Delete card", node("Card a")));
    expect(byId("wf-card-form")).toBeNull();
  });

  it("tests the card as edited, alone and outside the history", async () => {
    await click(button("Edit", node("Card a")));
    await type(byId("wf-test-input")!, "sample");
    await click(byId("wf-test-run")!);
    expect(runs()).toHaveLength(1);
    const { graph, hooks, opts, finish } = runs()[0];
    expect(graph.cards.map((c) => c.id)).toEqual(["a"]);
    expect(opts).toMatchObject({
      startCardId: "a",
      onlyStartCard: true,
      workflowId: null,
      model: "chat-model",
      initialInput: "sample",
    });
    await act(async () => hooks.onCardOutput?.("a", "half"));
    expect(byId("wf-test-output")!.textContent).toBe("half");
    const done = { cardId: "a", name: "Card a", status: "ok", output: "whole" };
    await act(async () => {
      hooks.onCardDone?.("a", done as never);
      finish({ status: "ok", cards: [done] } as never);
    });
    expect(byId("wf-test-output")!.textContent).toBe("whole");
    // A test is not a run of the flow.
    expect(byId("wf-run-warning")).toBeNull();
  });

  it("asks before a test too, and a refusal ends the test", async () => {
    flows()[0].graph_json = JSON.stringify({
      cards: [card("a", { unattended: true })],
      edges: [],
    });
    await click("← Workflows");
    await leavePage();
    await draw();
    await openFlow("Report");
    await click(button("Edit", node("Card a")));
    await click(byId("wf-test-run")!);
    expect(byId("wf-prerun")!.textContent).toContain(
      "Before this card is tested",
    );
    await click(button("Cancel", byId("wf-prerun")!));
    expect(byId("wf-prerun")).toBeNull();
    expect(byId("wf-test-error")!.textContent).toBe("Test cancelled.");

    await click(byId("wf-test-run")!);
    await click(byId("wf-prerun-approve")!);
    expect(runs()).toHaveLength(1);
    expect(runs()[0].graph.cards[0].armedWorkspace).toBe("/proj");
  });

  it("needs a model for a test", async () => {
    await draw(null);
    await click(button("Edit", node("Card a")));
    await click(byId("wf-test-run")!);
    expect(byId("wf-test-error")!.textContent).toMatch(/^Load a model first/);
    expect(runs()).toEqual([]);
  });

  it("does not test while a run is going", async () => {
    await click("Run workflow");
    await click(button("Edit", node("Card a")));
    await click(byId("wf-test-run")!);
    expect(byId("wf-test-error")!.textContent).toMatch(
      /^A workflow run is in progress/,
    );
    expect(runs()).toHaveLength(1);
  });
});

describe("sharing a flow", () => {
  const paste = (text: string) => type(byId("wf-import-textarea")!, text);
  const doc = (cards: WorkflowCard[]) =>
    JSON.stringify({ froglips_flow: 1, name: "Shared", graph: { cards, edges: [] } });

  it("copies the open flow as it is on screen", async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
    await type(nameField(), "Report 2");
    await click(byId("wf-export-btn")!);
    const copied = JSON.parse(
      vi.mocked(api.agentClipboardSet).mock.calls[0][0],
    );
    expect(copied).toMatchObject({ froglips_flow: 1, name: "Report 2" });
    expect(copied.graph.cards.map((c: WorkflowCard) => c.id)).toEqual(["a"]);
    expect(announced).toEqual(["Flow copied to clipboard"]);

    vi.mocked(api.agentClipboardSet).mockRejectedValueOnce("no clipboard");
    await click(byId("wf-export-btn")!);
    expect(alertText()).toBe("Failed to copy Flow: no clipboard");
  });

  it("explains text that is not a flow, until it is changed", async () => {
    await draw();
    await click("Import");
    expect(byId("wf-import-confirm")).toHaveProperty("disabled", true);
    await paste("hello");
    await click(byId("wf-import-confirm")!);
    expect(byId("wf-import-err")!.textContent).toMatch(/^Not valid JSON/);
    await paste("hello!");
    expect(byId("wf-import-err")).toBeNull();
    await click("Cancel");
    expect(byId("wf-import-textarea")).toBeNull();

    // A later import starts empty.
    await click("Import");
    expect(byId("wf-import-textarea")).toHaveProperty("value", "");
  });

  it("opens an imported flow switched off and says what was left out", async () => {
    await draw();
    await click("Import");
    await paste(
      doc([card("a", { schedule: "every 5m", prompt: "Do\u200b it" })]),
    );
    await click(byId("wf-import-confirm")!);
    expect(byId("wf-import-textarea")).toBeNull();
    expect(nameField().value).toBe("Shared");
    expect(byId("wf-notice")!.textContent).toBe(
      "Imported. Open each card and Arm it before the Flow can run. " +
        "Schedules were not imported: Card a (every 5m). " +
        "Hidden characters were removed from the text of: Card a (1). " +
        "Someone may have meant to slip instructions past you; read these cards closely.",
    );
    expect(savedGraph(101).cards[0]).toMatchObject({
      needsReview: true,
      schedule: null,
    });

    await click("Run workflow");
    expect(alertText()).toMatch(/^Card "Card a" needs review/);
    expect(runs()).toEqual([]);
    await click(byId("wf-notice")!);
    expect(byId("wf-notice")).toBeNull();
  });

  it("keeps the pasted text when the import cannot be saved", async () => {
    vi.mocked(api.workflowSave).mockRejectedValueOnce("disk full");
    await draw();
    await click("Import");
    await paste(doc([card("a")]));
    await click(byId("wf-import-confirm")!);
    expect(byId("wf-import-err")!.textContent).toBe(
      "Failed to import: disk full",
    );
    expect(byId("wf-import-textarea")).toHaveProperty(
      "value",
      doc([card("a")]),
    );
  });
});

describe("running a flow", () => {
  const ok = { status: "ok", cards: [] } as unknown as WorkflowRunResult;

  it("runs the cards on screen with the loaded model, and Stop stops it", async () => {
    addFlow(1, "Report", [card("a"), card("b")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    expect(runs()).toHaveLength(1);
    expect(runs()[0].graph).toEqual({
      cards: [
        expect.objectContaining({ id: "a" }),
        expect.objectContaining({ id: "b" }),
      ],
      edges: [{ from: "a", to: "b" }],
    });
    expect(runs()[0].opts).toMatchObject({
      workflowId: 1,
      model: "chat-model",
      defaultBackend: "ollama",
      serverStatus: READY,
    });
    expect(runs()[0].opts.startCardId).toBeUndefined();
    expect(byId("wf-run-warning")!.textContent).toContain("Run in progress");

    await click("Stop");
    expect(runs()[0].opts.signal.aborted).toBe(true);
    expect(announced).toContain("Workflow run stopped");
    await act(async () => runs()[0].finish(ok));
    expect(button("Run workflow").disabled).toBe(false);
  });

  it("keeps running after the page is left for the list", async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    await click("← Workflows");
    expect(runs()[0].opts.signal.aborted).toBe(false);
    await openFlow("Report");
    expect(button("Stop")).toBeTruthy();
  });

  it("asks for a model first when a card has none", async () => {
    addFlow(1, "Report", [
      card("a"),
      card("b", { model: "own:cloud", backend: "ollama" }),
    ]);
    await draw(null);
    await openFlow("Report");
    await click("Run workflow");
    expect(alertText()).toMatch(
      /^Load a model first — 1 card\(s\) without a model assignment: Card a\. /,
    );
    expect(runs()).toEqual([]);
  });

  it("runs one card alone, and only that card needs a model", async () => {
    addFlow(
      1,
      "Report",
      [card("a"), card("b", { model: "own:cloud", backend: "ollama" })],
      [],
    );
    await draw(null);
    await openFlow("Report");
    await click(button("Run", node("Card b")));
    expect(alertText()).toBeNull();
    expect(runs()[0].opts).toMatchObject({
      startCardId: "b",
      onlyStartCard: true,
      model: "",
    });

    await click(button("Run", node("Card a")));
    expect(runs()).toHaveLength(1);
    expect(alertText()).toMatch(/^Load a model first/);
  });

  it("starts no second run", async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    await click(button("Run", node("Card a")));
    expect(runs()).toHaveLength(1);
    expect(alertText()).toBe("A run is already in progress.");
  });

  it("does not run cards that are not one chain", async () => {
    addFlow(
      1,
      "Fork",
      [card("a"), card("b"), card("c")],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
      ],
    );
    addFlow(2, "Loose", [card("d"), card("e")], []);
    await draw();
    await openFlow("Fork");
    expect(byId("wf-warning")!.textContent).toMatch(/multiple outgoing edges/);
    expect(button("Run workflow").disabled).toBe(true);
    // Cards not connected yet are no mistake, but cannot run either.
    await click("← Workflows");
    await openFlow("Loose");
    expect(byId("wf-warning")).toBeNull();
    expect(button("Run workflow").disabled).toBe(true);
  });

  it("stops before asking anything when the folder is gone", async () => {
    vi.mocked(api.agentWorkspaceStatus).mockResolvedValue({
      workspace_root: null,
      unavailable: "/gone",
    });
    addFlow(1, "Report", [card("a", { unattended: true })]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    expect(alertText()).toContain("/gone");
    expect(byId("wf-prerun")).toBeNull();
    expect(runs()).toEqual([]);
  });

  it("asks what the flow should work on, for that run only", async () => {
    addFlow(1, "Report", [
      card("a", { prompt: "Answer the user's question." }),
      card("b"),
    ]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    await type(byId("wf-prerun-request")!, "Why frogs?");
    await click(button("Cancel", byId("wf-prerun")!));
    expect(byId("wf-prerun")).toBeNull();
    expect(runs()).toEqual([]);

    await click("Run workflow");
    await type(byId("wf-prerun-request")!, "Why toads?");
    await click(byId("wf-prerun-approve")!);
    expect(byId("wf-prerun")).toBeNull();
    expect(runs()[0].graph.cards.map((c) => c.prompt)).toEqual([
      "Answer the user's question.\n\nThe user's request for this run:\nWhy toads?",
      "Do b\n\nThe user's request for this run:\nWhy toads?",
    ]);
    await act(async () => runs()[0].finish(ok));
    await wait(1000);
    expect(saves()).toEqual([]);

    // Offered again the next time.
    await click("Run workflow");
    expect(byId("wf-prerun-request")).toHaveProperty("value", "Why toads?");
  });

  it("keeps an approval of the folder on the card", async () => {
    addFlow(1, "Report", [card("a", { unattended: true })]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    expect(byId("wf-prerun")!.textContent).toContain("/proj");
    await click(byId("wf-prerun-approve")!);
    expect(runs()[0].graph.cards[0].armedWorkspace).toBe("/proj");
    await wait(600);
    expect(savedGraph(1).cards[0].armedWorkspace).toBe("/proj");
    await act(async () => runs()[0].finish(ok));
    await click("Run workflow");
    expect(byId("wf-prerun")).toBeNull();
    expect(runs()).toHaveLength(2);
  });

  it("shows why a run failed and runs again from the card that broke", async () => {
    addFlow(1, "Report", [card("a"), card("b")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    await act(async () => {
      const { hooks, finish } = runs()[0];
      hooks.onCardStart?.("b");
      hooks.onCardError?.("b", "boom");
      finish({
        status: "failed",
        cards: [{ cardId: "b", name: "Card b", status: "error", error: "boom" }],
      } as never);
    });
    expect(alertText()).toBe(
      "Workflow failed — 1 card(s) errored:\nCard b: boom",
    );
    expect(node("Card b").dataset.state).toBe("failed");

    await click(byId("wf-run-rerun-b")!);
    expect(alertText()).toBeNull();
    expect(runs()[1].opts.startCardId).toBe("b");
    expect(runs()[1].opts.onlyStartCard).toBeUndefined();
    expect(runs()[1].graph.cards).toHaveLength(2);
  });

  it("clears the message of a failed run when another flow is opened", async () => {
    addFlow(1, "Report", [card("a")]);
    addFlow(2, "Other", [card("b")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    await act(async () =>
      runs()[0].finish({
        status: "failed",
        cards: [{ cardId: "a", name: "Card a", status: "error", error: "boom" }],
      } as never),
    );
    expect(alertText()).toContain("boom");
    await click("← Workflows");
    await openFlow("Other");
    expect(alertText()).toBeNull();
  });

  it("draws streamed text without drawing the page around it", async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
    await click("Run workflow");
    const { hooks } = runs()[0];
    await act(async () => hooks.onCardStart?.("a"));
    const before = h.pageRenders;
    for (const word of ["one ", "two ", "three"]) {
      hooks.onCardOutput?.("a", word);
      await wait(16);
    }
    expect(byId("wf-run-panel")!.textContent).toContain("one two three");
    expect(node("Card a").dataset.state).toBe("running");
    expect(h.pageRenders).toBe(before);
  });
});

describe("the history and skills panels", () => {
  beforeEach(async () => {
    addFlow(1, "Report", [card("a")]);
    await draw();
    await openFlow("Report");
  });

  it("lists past runs and adds the newest when a run ends", async () => {
    await click(byId("wf-open-history")!);
    expect(api.workflowRunsList).toHaveBeenCalledExactlyOnceWith(1);
    expect(byId("run-history-empty")).not.toBeNull();
    expect(byId("run-history-panel")!.getAttribute("aria-label")).toBe(
      "Run history for Report",
    );

    await click("Run workflow");
    h.history = [
      {
        id: 7,
        workflow_id: 1,
        started_at: 1_700_000_000,
        status: "ok",
        results_json: null,
      },
    ];
    await act(async () => runs()[0].finish({ status: "ok", cards: [] } as never));
    await settle();
    expect(byId("run-history-list")!.children).toHaveLength(1);

    await click(byId("run-history-close")!);
    expect(byId("run-history-panel")).toBeNull();
  });

  it("says why the history could not be read", async () => {
    vi.mocked(api.workflowRunsList).mockRejectedValueOnce("locked");
    await click(byId("wf-open-history")!);
    expect(alertText()).toBe("Load failed: locked");
  });

  it("opens and closes the skills of this flow, under the name on screen", async () => {
    await type(nameField(), "Report 2");
    await click(byId("wf-open-skills")!);
    expect(api.workflowSkillList).toHaveBeenCalledWith(1);
    const panel = document.querySelector(".skills-panel-overlay")!;
    expect(panel.textContent).toContain("Report 2");
    await click(panel.querySelector<HTMLElement>(".skills-panel-close")!);
    expect(document.querySelector(".skills-panel-overlay")).toBeNull();
  });
});
