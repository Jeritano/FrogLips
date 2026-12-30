import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Activity, act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * The Table page as a user meets it, with the real run provider and a stand-in
 * for the engine. Leaving the page is done the way App does it: the page stays
 * mounted inside a hidden <Activity>.
 */
const mocks = vi.hoisted(() => ({
  profile: null as { total_ram_gb: number } | null,
  drawn: [] as string[],
  settings: {} as Record<string, unknown>,
  save: vi.fn(async (_o: { defaultPath: string }) => null as string | null),
  engine: {
    config: null as unknown,
    hooks: null as unknown,
    opts: null as unknown,
    finish: (_reason?: string) => {},
  },
  api: {
    openrouterHasKey: vi.fn(async () => true),
    openrouterListModels: vi.fn(async () => [
      {
        id: "acme/big",
        name: "Acme Big",
        prompt_price: "0.001",
        completion_price: "0.002",
      },
    ]),
    listAllModels: vi.fn(async () => ({
      mlx: [],
      ollama: [
        { id: "small", size_bytes: 40e9 },
        { id: "other", size_bytes: 40e9 },
      ],
    })),
    roundtableRunList: vi.fn(async (_table: string | null) => [] as unknown[]),
    roundtableRunGet: vi.fn(),
    roundtableRunDelete: vi.fn(async () => undefined),
    roundtableRunSave: vi.fn(async (..._a: unknown[]) => 1),
    roundtableSaveFile: vi.fn(async (_dest: string, _text: string) => undefined),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: mocks.api }));
vi.mock("../../lib/diagnostics", () => ({ logDiag: vi.fn() }));
vi.mock("../../lib/announce", () => ({ announce: () => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => mocks.settings;
  return { useSettingsGetter: () => get };
});
vi.mock("../../hooks/useHardwareProfile", () => ({
  useHardwareProfile: () => ({ profile: mocks.profile }),
}));
vi.mock("../Markdown", () => ({
  Markdown: ({ text }: { text: string }) => {
    mocks.drawn.push(text);
    return <div className="md">{text}</div>;
  },
}));
vi.mock("../../lib/roundtable/engine", () => ({
  runRoundtable: vi.fn(
    (config: unknown, hooks: unknown, opts: unknown) =>
      new Promise((resolve) => {
        mocks.engine = {
          config,
          hooks,
          opts,
          finish: (reason = "max_rounds") =>
            resolve({
              reason,
              totals: {
                turns: 2,
                tokensIn: 1000,
                tokensOut: 234,
                usd: 0.25,
                usdPartial: true,
              },
            }),
        };
      }),
  ),
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { RoundtableView } from "../RoundtableView";
import { RoundtableRunProvider } from "../../lib/roundtable/run-context";
import type { RoundtableHooks } from "../../lib/roundtable/engine";
import type { RoundtableConfig, Turn } from "../../lib/roundtable/types";

// The runtime's own `localStorage` is only partial; use an in-memory one.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
  configurable: true,
});

const seat = (id: string, name: string, optionKey: string) => ({
  id,
  name,
  color: "#22c55e",
  optionKey,
  system: `You are ${name}.`,
  temperature: 0.8,
});
const TEA = {
  id: "tea",
  name: "Tea table",
  seats: [seat("a", "Ann", "ollama::small"), seat("b", "Bo", "openrouter::acme/big")],
  topic: "Is tea better?",
  memoryMode: "full",
  maxRounds: 5,
  maxUsd: 0,
};
const COFFEE = {
  ...TEA,
  id: "coffee",
  name: "Coffee table",
  topic: "Is coffee better?",
  seats: [seat("c", "Cy", "custom::cb1"), seat("d", "Di", "ollama::other")],
};

let box: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.drawn = [];
  mocks.profile = null;
  mocks.settings = {
    custom_backends: [{ id: "cb1", name: "Lab", model: "lab-7b" }],
  };
  mocks.api.roundtableRunList.mockResolvedValue([]);
  localStorage.clear();
  localStorage.setItem("froglips.demoTableSeeded", "1");
  localStorage.setItem("roundtable.saved", JSON.stringify([TEA, COFFEE]));
  slot = document.createElement("div");
  slot.id = "roundtable-topbar-slot";
  box = document.createElement("div");
  document.body.append(slot, box);
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
  slot.remove();
  vi.useRealTimers();
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
/** For what goes through a lazily loaded module: waits until `words` show. */
async function appears(words: string) {
  for (let i = 0; i < 200 && !text().includes(words); i++)
    await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(text()).toContain(words);
}
async function show(onScreen = true) {
  await act(async () =>
    root.render(
      <RoundtableRunProvider>
        <Activity mode={onScreen ? "visible" : "hidden"}>
          <RoundtableView />
        </Activity>
      </RoundtableRunProvider>,
    ),
  );
  await settle();
}
const leavePage = () => show(false);
const comeBack = () => show(true);

const view = () =>
  box.querySelector("[data-testid]")?.getAttribute("data-testid");
const text = () => `${slot.textContent}\n${box.textContent}`;
function button(name: string | RegExp): HTMLButtonElement {
  const b = [...document.querySelectorAll("button")].find((x) => {
    const t = (x.getAttribute("aria-label") ?? x.textContent ?? "").trim();
    return typeof name === "string" ? t === name : name.test(t);
  });
  if (!b) throw new Error(`no button ${name}`);
  return b;
}
async function click(name: string | RegExp) {
  await act(async () => button(name).click());
  await settle();
}
const field = <T extends HTMLElement = HTMLInputElement>(sel: string, n = 0) =>
  document.querySelectorAll(sel)[n] as T;
async function type(sel: string, value: string, n = 0) {
  const el = field(sel, n);
  const proto = Object.getPrototypeOf(el);
  const set = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    set.call(el, value);
    el.dispatchEvent(
      new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
}
const saved = () => JSON.parse(localStorage.getItem("roundtable.saved")!);
const seatNames = () =>
  [...document.querySelectorAll('input[aria-label="Seat name"]')].map(
    (i) => (i as HTMLInputElement).value,
  );
const seatModels = () =>
  [...document.querySelectorAll('select[aria-label="Model"]')].map(
    (i) => (i as HTMLSelectElement).value,
  );

const turn = (id: string, speaker: string, words: string, status = "done") =>
  ({
    id,
    seatId: speaker,
    speaker,
    color: "#22c55e",
    text: words,
    status,
    round: 0,
    kind: "seat",
    tokensIn: 0,
    tokensOut: 0,
    usd: 0,
  }) as Turn;
const hooks = () => mocks.engine.hooks as RoundtableHooks;
const finish = async (reason?: string) => {
  await act(async () => mocks.engine.finish(reason));
  await settle();
};
async function startTea() {
  await show();
  await click(/^Tea table/);
  await click("Start roundtable");
}

describe("Table page: starting", () => {
  it("runs the table with the seats, prices and limits on screen", async () => {
    await show();
    await click(/^Tea table/);
    expect(field<HTMLTextAreaElement>(".rt-topic").value).toBe("Is tea better?");
    await type('input[aria-label="Seat name"]', "  ");
    await type('input[type="number"][max="30"]', "9");
    await click("Start roundtable");
    expect(view()).toBe("roundtable-live");
    expect(mocks.engine.config).toEqual({
      seats: [
        {
          id: "a",
          name: "Speaker",
          color: "#22c55e",
          backend: "ollama",
          model: "small",
          modelLabel: "small",
          system: "You are Ann.",
          temperature: 0.8,
          maxTokens: 512,
        },
        {
          id: "b",
          name: "Bo",
          color: "#22c55e",
          backend: "openrouter",
          model: "acme/big",
          modelLabel: "Acme Big",
          system: "You are Bo.",
          temperature: 0.8,
          maxTokens: 512,
        },
      ],
      topic: "Is tea better?",
      turnControl: "round-robin",
      memoryMode: "full",
      recentWindow: 6,
      stop: { maxRounds: 9, maxTokens: null, maxUsd: null },
    } satisfies RoundtableConfig);
    expect((mocks.engine.opts as { prices: unknown }).prices).toEqual({
      a: null,
      b: { inPerToken: 0.001, outPerToken: 0.002 },
    });
  });

  it("says what is missing instead of starting", async () => {
    await show();
    await click(/^Tea table/);
    await type(".rt-topic", " ");
    await click("Start roundtable");
    expect(box.querySelector('[role="alert"]')?.textContent).toBe("Enter a topic.");
    await type(".rt-topic", "Tea");
    expect(box.querySelector('[role="alert"]')).toBeNull();
    await type('select[aria-label="Model"]', "", 1);
    await click("Start roundtable");
    expect(box.querySelector('[role="alert"]')?.textContent).toBe(
      'Pick a model for "Bo".',
    );
    expect(view()).toBe("roundtable-setup");
  });

  it("asks for a second click when the models do not fit together, again after a model change", async () => {
    mocks.profile = { total_ram_gb: 16 };
    await show();
    await click(/^Tea table/);
    expect(box.querySelector(".rt-warn-banner")).toBeNull();
    await type('select[aria-label="Model"]', "ollama::other", 1);
    expect(box.querySelector(".rt-warn-banner")).not.toBeNull();
    await click("Start roundtable");
    expect(text()).toContain("Click Start again to run anyway.");
    await type('select[aria-label="Model"]', "openrouter::acme/big", 1);
    await type('select[aria-label="Model"]', "ollama::other", 1);
    await click("Start roundtable");
    expect(view()).toBe("roundtable-setup");
    await type('input[aria-label="Seat name"]', "Anna");
    await click("Start roundtable");
    expect(view()).toBe("roundtable-live");
  });

  it("says so when there is no model to pick, until there is one", async () => {
    // Past the time a list of models is reused.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    const { settings } = mocks;
    mocks.settings = {};
    mocks.api.openrouterHasKey.mockResolvedValueOnce(false);
    mocks.api.listAllModels.mockResolvedValueOnce({ mlx: [], ollama: [] });
    await show();
    await click(/^Tea table/);
    expect(box.querySelector('[role="alert"]')?.textContent).toContain(
      "No cloud or Ollama models found.",
    );
    mocks.settings = settings;
    await leavePage();
    await comeBack();
    expect(seatModels()).toEqual(["ollama::small", "openrouter::acme/big"]);
    expect(box.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("Table page: running", () => {
  it("keeps running while another page is open and shows the result on return", async () => {
    await startTea();
    await act(async () => hooks().onTurnStart?.(turn("1", "Ann", "", "streaming")));
    await leavePage();
    await act(async () => hooks().onTurnDone?.(turn("1", "Ann", "Tea wins")));
    await comeBack();
    expect(view()).toBe("roundtable-live");
    expect(text()).toContain("Tea wins");
    expect(button("Stop")).toBeTruthy();

    await leavePage();
    await finish();
    expect(mocks.api.roundtableRunSave).toHaveBeenCalledOnce();
    const [table, name, topic, turns, json] =
      mocks.api.roundtableRunSave.mock.calls[0];
    expect([table, topic, turns]).toEqual(["tea", "Is tea better?", 1]);
    expect(name).toMatch(/^Is tea better\? · /);
    const { seats, topic: t, memoryMode, maxRounds, maxUsd } = TEA;
    expect(JSON.parse(json as string)).toMatchObject({
      v: 1,
      editor: { seats, topic: t, memoryMode, maxRounds, maxUsd },
      run: { turns: [{ text: "Tea wins" }], endReason: "max_rounds" },
    });
    await comeBack();
    expect(box.querySelector(".rt-end")?.textContent).toContain(
      "Ended — max rounds · 2 turns · $0.25 · saved",
    );
    expect(slot.textContent).toContain("1,234 tok");
    expect(slot.textContent).toContain("$0.25+");
  });

  it("draws a finished turn once while the next one streams", async () => {
    await startTea();
    await act(async () => {
      hooks().onTurnStart?.(turn("1", "Ann", "done words"));
      hooks().onTurnStart?.(turn("2", "Bo", "", "streaming"));
    });
    const before = mocks.drawn.length;
    for (const d of ["a ", "b ", "c"]) {
      await act(async () => {
        hooks().onTurnDelta?.("2", d);
        await new Promise((r) => setTimeout(r, 25));
      });
    }
    expect(box.querySelector(".rt-streaming")?.textContent).toBe("a b c▍");
    expect(mocks.drawn.length).toBe(before);
  });

  it("puts a moderator's words in on Enter, not while composing a character", async () => {
    await startTea();
    const enter = (isComposing: boolean) =>
      act(async () => {
        field(".rt-inject input").dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
        );
      });
    await type(".rt-inject input", "Stay on topic");
    await enter(true);
    expect(box.querySelector(".rt-moderator")).toBeNull();
    await enter(false);
    expect(box.querySelector(".rt-moderator")?.textContent).toContain("Stay on topic");
    expect(field(".rt-inject input").value).toBe("");
  });

  it("keeps half-typed moderator words for the next run", async () => {
    await startTea();
    await act(async () => hooks().onTurnStart?.(turn("1", "Ann", "x")));
    await type(".rt-inject input", "Half a tho");
    await finish("stopped");
    expect(box.querySelector(".rt-inject")).toBeNull();
    await click("New table");
    expect(view()).toBe("roundtable-setup");
    await click("Start roundtable");
    expect(field(".rt-inject input").value).toBe("Half a tho");
  });

  it("clears the run and restores the defaults on a confirmed reset", async () => {
    await startTea();
    await act(async () => hooks().onTurnStart?.(turn("1", "Ann", "x")));
    await finish();
    await click("Reset");
    expect(view()).toBe("roundtable-live");
    await click("Confirm reset?");
    expect(view()).toBe("roundtable-setup");
    expect(field('input[aria-label="Roundtable name"]').value).toBe("Tea table");
    expect(seatNames()).toEqual(["The Optimist", "The Skeptic"]);
    expect(seatModels()).toEqual(["", ""]);
    expect(field('input[type="number"][max="30"]').value).toBe("4");
    expect(field('input[type="number"][step="0.1"]').value).toBe("0.5");
  });

  it("warns when the outcome could not be stored, and can still save it to a file", async () => {
    mocks.api.roundtableRunSave.mockRejectedValueOnce(new Error("disk full"));
    await startTea();
    await act(async () => hooks().onTurnStart?.(turn("1", "Ann", "Tea wins")));
    await finish();
    expect(box.querySelector('.rt-end [role="alert"]')?.textContent).toContain(
      "could not save this outcome, use Save to file",
    );
    mocks.save.mockResolvedValueOnce("/tmp/tea.md");
    await click("Save to file…");
    await appears("Saved to /tmp/tea.md");
    expect(mocks.save.mock.calls[0][0].defaultPath).toBe("Is_tea_better_.md");
    expect(mocks.api.roundtableSaveFile.mock.calls[0]).toEqual([
      "/tmp/tea.md",
      "# Roundtable — Is tea better?\n\n_1 turns · 1,234 tokens · $0.25+_\n\n---\n\n**Ann:**\n\nTea wins\n",
    ]);
    mocks.save.mockResolvedValueOnce("/tmp/tea.json");
    mocks.api.roundtableSaveFile.mockRejectedValueOnce(new Error("no access"));
    await click("Save to file…");
    await appears("Save failed: no access");
    expect(JSON.parse(mocks.api.roundtableSaveFile.mock.calls[1][1])).toMatchObject({
      topic: "Is tea better?",
      turns: [{ text: "Tea wins" }],
    });
  });

  it("copies the finished turns", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await startTea();
    await act(async () => {
      hooks().onTurnStart?.(turn("1", "Ann", "Tea wins"));
      hooks().onTurnStart?.(turn("2", "Bo", "half", "error"));
    });
    await finish();
    await click("Copy");
    expect(writeText).toHaveBeenCalledWith(
      "# Roundtable — Is tea better?\n\n**Ann:** Tea wins",
    );
  });
});

describe("Table page: saved tables", () => {
  it("saves an edit after a pause, into the open table only", async () => {
    await show();
    await click(/^Tea table/);
    vi.useFakeTimers();
    await type(".rt-topic", "Green tea?");
    await type('input[aria-label="Roundtable name"]', "Green");
    await act(async () => void vi.advanceTimersByTime(300));
    expect(saved()[0].topic).toBe("Is tea better?");
    await act(async () => void vi.advanceTimersByTime(200));
    vi.useRealTimers();
    expect(saved()).toEqual([
      { ...TEA, name: "Green", topic: "Green tea?" },
      COFFEE,
    ]);
    await click("← Tables");
    await click(/^Coffee table/);
    expect(field<HTMLTextAreaElement>(".rt-topic").value).toBe("Is coffee better?");
    expect(seatModels()).toEqual(["custom::cb1", "ollama::other"]);
  });

  it("does not lose an edit when the page is left right after typing", async () => {
    await show();
    await click(/^Tea table/);
    await type(".rt-topic", "White tea?");
    await leavePage();
    expect(saved()[0].topic).toBe("White tea?");
    await comeBack();
    expect(view()).toBe("roundtable-setup");
    expect(field<HTMLTextAreaElement>(".rt-topic").value).toBe("White tea?");
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(saved()[0].topic).toBe("White tea?");
  });

  it("makes a table from a template and opens it", async () => {
    await show();
    await click(/^CreateSci-fi worldbuilding/);
    expect(view()).toBe("roundtable-setup");
    expect(field('input[aria-label="Roundtable name"]').value).toBe(
      "Sci-fi worldbuilding",
    );
    expect(seatNames()).toEqual(["The Architect", "The Historian", "The Dissident"]);
    expect(saved()).toHaveLength(3);
    expect(saved()[2]).toMatchObject({
      name: "Sci-fi worldbuilding",
      topic: "Build a world where: ",
      memoryMode: "recent",
      maxRounds: 4,
      maxUsd: 0.5,
    });
  });

  it("keeps model picks and extra seats when a preset is applied", async () => {
    await show();
    await click(/^Tea table/);
    await click("+ Add participant");
    await click("Interview");
    expect(seatNames()).toEqual(["The Interviewer", "The Expert", "Seat 3"]);
    expect(seatModels()).toEqual(["ollama::small", "openrouter::acme/big", ""]);
    expect(field<HTMLTextAreaElement>(".rt-topic").value).toBe("Interview about: ");
    await click("Remove seat");
    expect(seatNames()).toEqual(["The Expert", "Seat 3"]);
    expect(document.querySelector(".rt-seat-x")).toBeNull();
  });

  it("puts its header in the app's top bar", async () => {
    await show();
    expect(slot.querySelector("h1")?.textContent).toBe("Roundtable");
    expect(box.querySelector("h1")).toBeNull();
    await click(/^Tea table/);
    expect(slot.querySelector(".rt-setup-head.in-topbar .wf-name-input")).toBeTruthy();
    await click("Start roundtable");
    expect(slot.querySelector(".rt-live-head.in-topbar")).toBeTruthy();
  });
});

describe("Table page: outcomes", () => {
  const row = (id: number, table_id: string | null, name: string) => ({
    id,
    table_id,
    name,
    topic: "t",
    turns: 1,
    created_at: 0,
  });
  const { id: _id, name: _name, ...teaSettings } = TEA;
  const stored = (id: number, table_id: string | null, editor: unknown) => ({
    ...row(id, table_id, `Outcome ${id}`),
    transcript_json: JSON.stringify({
      v: 1,
      editor,
      run: {
        config: { topic: "Is tea better?", seats: [{ id: "a", name: "Ann" }] },
        turns: [turn("1", "Ann", "Old words")],
        totals: { turns: 1, tokensIn: 0, tokensOut: 0, usd: 0, usdPartial: false },
        endReason: "max_rounds",
        completedAt: 1,
      },
    }),
  });
  beforeEach(() => {
    mocks.api.roundtableRunList.mockImplementation(async (table) =>
      [row(1, "tea", "Outcome 1"), row(2, "gone", "Outcome 2")].filter(
        (r) => table === null || r.table_id === table,
      ),
    );
  });

  it("opens a table's outcome, goes back, and deletes it after a second click", async () => {
    mocks.api.roundtableRunGet.mockResolvedValue(stored(1, "tea", teaSettings));
    await show();
    await click(/^Tea table/);
    await click("Outcomes (1)");
    expect(view()).toBe("roundtable-outcomes");
    await click(/^Outcome 1/);
    expect(view()).toBe("roundtable-outcome");
    expect(text()).toContain("Old words");
    await click("← Outcomes");
    expect(view()).toBe("roundtable-outcomes");
    await click("Delete outcome Outcome 1");
    expect(mocks.api.roundtableRunDelete).not.toHaveBeenCalled();
    mocks.api.roundtableRunList.mockResolvedValue([]);
    await click("Delete outcome Outcome 1 for good");
    expect(mocks.api.roundtableRunDelete).toHaveBeenCalledWith(1);
    expect(text()).toContain("No saved outcomes yet");
    await click("← Tea table");
    expect(view()).toBe("roundtable-setup");
  });

  it("keeps a slow list of outcomes off the table opened after it", async () => {
    let answerTea = (_: unknown[]) => {};
    mocks.api.roundtableRunList.mockImplementation((table) =>
      table === "tea"
        ? new Promise((resolve) => (answerTea = resolve))
        : Promise.resolve([]),
    );
    await show();
    await click(/^Tea table/);
    await click("← Tables");
    await click(/^Coffee table/);
    await act(async () => answerTea([row(3, "tea", "Outcome 3")]));
    expect(field(".wf-name-input", 0)).toBeTruthy();
    expect(text()).not.toContain("Outcomes (1)");
  });

  it("runs an outcome again in its own table when nothing changed", async () => {
    mocks.api.roundtableRunGet.mockResolvedValue(stored(1, "tea", teaSettings));
    await show();
    await click(/^Tea table/);
    await click("Outcomes (1)");
    await click(/^Outcome 1/);
    await click("Run again");
    expect(view()).toBe("roundtable-setup");
    expect(saved()).toHaveLength(2);
    expect(field('input[aria-label="Roundtable name"]').value).toBe("Tea table");
  });

  it("runs an outcome with other settings in a new table", async () => {
    mocks.api.roundtableRunGet.mockResolvedValue(
      stored(2, "gone", { ...teaSettings, seats: [], topic: "Old topic", maxRounds: 7 }),
    );
    await show();
    expect(text()).toContain("Other outcomes");
    expect(text()).not.toContain("Outcome 1");
    await click(/^Outcome 2/);
    await click("Run again");
    expect(saved()).toHaveLength(3);
    expect(saved()[0]).toEqual(TEA);
    expect(field('input[aria-label="Roundtable name"]').value).toBe("Outcome 2 (again)");
    expect(field<HTMLTextAreaElement>(".rt-topic").value).toBe("Old topic");
    expect(field('input[type="number"][max="30"]').value).toBe("7");
    expect(seatNames()).toHaveLength(2);
  });

  it("goes back to the tables from an outcome opened there", async () => {
    mocks.api.roundtableRunGet.mockResolvedValue(stored(2, "gone", teaSettings));
    await show();
    await click(/^Outcome 2/);
    await click("← Tables");
    expect(view()).toBe("roundtable-list");
  });

  it("says when a stored outcome cannot be read", async () => {
    mocks.api.roundtableRunGet.mockResolvedValue({
      ...row(2, "gone", "Outcome 2"),
      transcript_json: "{",
    });
    await show();
    await click(/^Outcome 2/);
    expect(view()).toBe("roundtable-list");
    expect(text()).toContain("Could not read that outcome (corrupt data).");
  });

  it("lists a new outcome under its table when the run ends", async () => {
    mocks.api.roundtableRunList.mockResolvedValue([]);
    await startTea();
    await act(async () => hooks().onTurnStart?.(turn("1", "Ann", "x")));
    mocks.api.roundtableRunList.mockResolvedValue([row(3, "tea", "Outcome 3")]);
    await finish();
    await click("New table");
    expect(button("Outcomes (1)")).toBeTruthy();
  });

  it("stores one sample outcome for a first-time user, never a second", async () => {
    mocks.api.roundtableRunList.mockResolvedValue([]);
    localStorage.removeItem("froglips.demoTableSeeded");
    await show();
    expect(mocks.api.roundtableRunSave).toHaveBeenCalledOnce();
    const [table, name, , turns] = mocks.api.roundtableRunSave.mock.calls[0];
    expect([table, turns]).toEqual([null, 5]);
    expect(name).toBe("Sample — two models debate local vs cloud (delete me)");
    await leavePage();
    await comeBack();
    act(() => root.unmount());
    root = createRoot(box);
    await show();
    expect(mocks.api.roundtableRunSave).toHaveBeenCalledOnce();
  });
});
