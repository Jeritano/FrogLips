/** The fields of the card editor, one by one, and how it opens and closes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkflowCard } from "../../../types";

const m = vi.hoisted(() => ({ listAllModels: vi.fn() }));
vi.mock("../../../lib/tauri-api", () => ({
  api: { listAllModels: m.listAllModels },
}));

import { CardForm } from "../CardForm";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const card = (over: Partial<WorkflowCard> = {}): WorkflowCard => ({
  id: "c1",
  name: "Tester",
  preset: "general",
  prompt: "do a thing",
  tools: [],
  schedule: null,
  backend: null,
  placed: true,
  x: 0,
  y: 0,
  ...over,
});

const store = new Map<string, string>();
let root: Root;
let box: HTMLElement;
let reducedMotion = true;
const onSave = vi.fn();
const onClose = vi.fn();

async function open(
  c: WorkflowCard,
  extra: Partial<ComponentProps<typeof CardForm>> = {},
) {
  await act(async () =>
    root.render(
      <CardForm
        card={c}
        origin={null}
        isNew={false}
        onSave={onSave}
        onClose={onClose}
        {...extra}
      />,
    ),
  );
}

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
/** The control inside the label that starts with `text`. */
const field = (text: string) =>
  [...box.querySelectorAll("label")]
    .find((l) => l.querySelector("span")?.textContent?.startsWith(text))!
    .querySelector("input,select,textarea") as Field;
const button = (text: string) =>
  [...box.querySelectorAll("button")].find((b) =>
    b.textContent?.trim().startsWith(text),
  ) as HTMLButtonElement;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
async function put(el: Field, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(el),
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}
async function saved(): Promise<WorkflowCard> {
  await click(button("Save"));
  return onSave.mock.lastCall![0];
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  reducedMotion = true;
  m.listAllModels.mockResolvedValue({
    mlx: [{ id: "org/mlx", size_bytes: 1, backend: "mlx" }],
    ollama: [{ id: "llama3:8b", size_bytes: 1, backend: "ollama" }],
  });
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: reducedMotion && q.includes("reduce"),
  }));
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("CardForm: the card's model", () => {
  it("keeps the backend of the picked model, and clears both for the default", async () => {
    await open(card());
    await put(field("Model"), "mlx::org/mlx");
    expect(await saved()).toMatchObject({ model: "org/mlx", backend: "mlx" });
    await put(field("Model"), "");
    expect(await saved()).toMatchObject({ model: null, backend: null });
  });

  it("adds the missing backend of an older card", async () => {
    await open(card({ model: "org/mlx" }));
    expect((field("Model") as HTMLSelectElement).value).toBe("mlx::org/mlx");
    expect(await saved()).toMatchObject({ model: "org/mlx", backend: "mlx" });
  });

  it("keeps a model that is not installed", async () => {
    await open(card({ model: "big:cloud", backend: "ollama" }));
    const select = field("Model") as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe("big:cloud (ollama)");
    expect(await saved()).toMatchObject({
      model: "big:cloud",
      backend: "ollama",
    });
  });

  describe("on the built-in engine", () => {
    const names = (select: Field) =>
      [...(select as HTMLSelectElement).options].map((o) => o.textContent);
    const shown = (select: Field) =>
      (select as HTMLSelectElement).selectedOptions[0].textContent;

    // What the built-in engine can load is in the MLX list as well.
    beforeEach(() =>
      m.listAllModels.mockResolvedValue({
        native: [{ id: "org/both", size_bytes: 1, backend: "native" }],
        mlx: [
          { id: "org/both", size_bytes: 1, backend: "mlx" },
          { id: "org/mlx", size_bytes: 1, backend: "mlx" },
        ],
        ollama: [],
      }),
    );

    it("can be picked, for the card and for its node", async () => {
      await open(card({ nodeType: "critic" }));
      expect(names(field("Model"))).toEqual([
        "System default",
        "org/both (mlx)",
        "org/mlx (mlx)",
        "org/both (built-in engine)",
      ]);
      await put(field("Model"), "native::org/both");
      await put(field("Critic model"), "native::org/both");
      expect(shown(field("Critic model"))).toBe("org/both (built-in engine)");
      expect(await saved()).toMatchObject({
        model: "org/both",
        backend: "native",
        nodeConfig: { criticModel: "org/both", criticBackend: "native" },
      });
    });

    it("is not guessed for an older card that names no backend", async () => {
      await open(card({ model: "org/both" }));
      expect(await saved()).toMatchObject({
        model: "org/both",
        backend: "mlx",
      });
    });

    it("is still shown when it can no longer load the model", async () => {
      await open(
        card({
          model: "org/mlx",
          backend: "native",
          nodeType: "critic",
          nodeConfig: { criticModel: "org/mlx", criticBackend: "native" },
        }),
      );
      expect(shown(field("Model"))).toBe("org/mlx (built-in engine)");
      expect(shown(field("Critic model"))).toBe("org/mlx (built-in engine)");
    });
  });

  it("says when the list is loading and when it could not be read", async () => {
    let fail!: (e: Error) => void;
    m.listAllModels.mockReturnValue(new Promise((_, no) => (fail = no)));
    await open(card());
    const select = field("Model") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.textContent).toBe("Loading models…");
    await act(async () => fail(new Error("no")));
    expect(select.disabled).toBe(false);
    expect(select.textContent).toBe(
      "System default (model list failed to load)",
    );
    expect(box.textContent).toContain(
      "Could not load the installed-models list.",
    );
  });
});

describe("CardForm: names, prompts and color", () => {
  it("saves what was typed, and an empty system prompt as none", async () => {
    await open(card({ systemPrompt: "Be brief" }));
    expect(box.querySelector(".wf-collapse-badge")!.textContent).toBe("• set");
    await put(field("Agent name"), "Ada");
    await put(box.querySelector('[placeholder^="Persona"]')!, "");
    await put(box.querySelector('[placeholder^="What should"]')!, "Read it");
    expect(await saved()).toMatchObject({
      name: "Ada",
      systemPrompt: null,
      prompt: "Read it",
    });
    expect(box.querySelector(".wf-collapse-badge")).toBeNull();
  });

  it("gives the card a random name and a color", async () => {
    await open(card());
    await click(box.querySelector('[aria-label="Reroll name"]')!);
    const sky = box.querySelector('[role="radio"][aria-label="Sky"]')!;
    await click(sky);
    expect(sky.getAttribute("aria-checked")).toBe("true");
    const c = await saved();
    expect(c.color).toBe("#0ea5e9");
    expect(c.name).toBe((field("Agent name") as HTMLInputElement).value);
    expect(c.name).not.toBe("Tester");
  });

  it("keeps typed text when the same card is handed in again", async () => {
    await open(card());
    await put(field("Agent name"), "Ada");
    await open(card());
    expect(field("Agent name").value).toBe("Ada");
    await open(card({ id: "c2", name: "Other" }));
    expect(field("Agent name").value).toBe("Other");
  });
});

describe("CardForm: numbers stay inside their limits", () => {
  it("for the model settings", async () => {
    await open(card());
    await put(field("Temperature"), "9");
    await put(field("Top-p"), "-1");
    await put(field("Max tokens"), "999999");
    expect((await saved()).params).toEqual({
      temperature: 2,
      top_p: 0,
      max_tokens: 131072,
    });
    await put(field("Temperature"), "");
    await put(field("Max tokens"), "0");
    expect((await saved()).params).toEqual({
      temperature: null,
      top_p: 0,
      max_tokens: null,
    });
  });

  it("for the retries, whose wait is only there with a retry", async () => {
    await open(card());
    expect(field("Backoff ms").disabled).toBe(true);
    await put(field("Retry on error"), "9");
    expect((await saved()).retry).toEqual({ max: 5, backoff_ms: 1000 });
    await put(field("Backoff ms"), "90000");
    expect((await saved()).retry).toEqual({ max: 5, backoff_ms: 60000 });
    await put(field("Retry on error"), "0");
    expect((await saved()).retry).toBeNull();
  });
});

describe("CardForm: halt gate, question and budget", () => {
  it("saves them beside the settings of the node type", async () => {
    await open(card({ nodeType: "moa", nodeConfig: { members: 4 } }));
    expect(field("equals value").disabled).toBe(true);
    await put(field("Halt when key"), "state");
    await put(field("equals value"), "done");
    await put(field("Ask me before the next card"), "Go on?");
    await put(field("Budget: max tokens"), "5000000");
    await put(field("Budget: max seconds"), "90");
    await put(field("When budget hit"), "stop");
    expect((await saved()).nodeConfig).toEqual({
      members: 4,
      haltWhen: { key: "state", equals: "done" },
      confirmBeforeNext: "Go on?",
      maxTokens: 1_000_000,
      maxMs: 90_000,
      onExceed: "stop",
    });
    await put(field("Halt when key"), "");
    await put(field("Budget: max tokens"), "");
    await put(field("Ask me before the next card"), "");
    expect((await saved()).nodeConfig).toMatchObject({
      haltWhen: null,
      maxTokens: null,
      confirmBeforeNext: null,
    });
  });

  it("leaves the budget to the Budget node's own settings", async () => {
    await open(card({ nodeType: "budget" }));
    expect(box.textContent).not.toContain("Budget: max tokens");
    await put(field("Max seconds"), "7200");
    await put(field("When ceiling hit"), "stop");
    expect((await saved()).nodeConfig).toEqual({
      maxMs: 3_600_000,
      onExceed: "stop",
    });
  });
});

describe("CardForm: the settings of each node type", () => {
  it("shows none for an ordinary agent", async () => {
    await open(card());
    expect(box.textContent).not.toContain("Orchestration settings");
    await put(field("Node type"), "blackboard");
    expect(box.textContent).toContain("Orchestration settings");
    await put(field("Operation"), "clear");
    expect(await saved()).toMatchObject({
      nodeType: "blackboard",
      nodeConfig: { blackboardOp: "clear" },
    });
  });

  it("several answers to one question: how many and how they are merged", async () => {
    await open(card({ nodeType: "consistency" }));
    await put(field("Samples"), "20");
    await put(field("Aggregate by"), "vote");
    await put(field("Synthesis instruction"), "Shortest wins");
    await put(field("Synthesis model"), "ollama::llama3:8b");
    expect((await saved()).nodeConfig).toEqual({
      members: 8,
      voteMode: "vote",
      synthPrompt: "Shortest wins",
      synthModel: "llama3:8b",
      synthBackend: "ollama",
    });
    await put(field("Node type"), "moa");
    expect(field("Proposers").value).toBe("8");
    expect(box.textContent).not.toContain("Aggregate by");
  });

  it("critic", async () => {
    await open(card({ nodeType: "critic" }));
    await put(field("Max iterations"), "0");
    await put(field("Pass score"), "101");
    await put(field("Critic instruction"), "Be strict");
    await put(field("Critic system prompt"), "A judge");
    await put(field("Critic model"), "mlx::org/mlx");
    await put(field("Verify command"), "npm test");
    expect((await saved()).nodeConfig).toEqual({
      maxIters: 1,
      passThreshold: 100,
      criticPrompt: "Be strict",
      criticSystemPrompt: "A judge",
      criticModel: "org/mlx",
      criticBackend: "mlx",
      verifyCmd: "npm test",
    });
  });

  it("cascade", async () => {
    await open(card({ nodeType: "cascade" }));
    await put(field("Escalate if score below"), "55");
    await put(field("Escalation model"), "mlx::org/mlx");
    await put(field("Scorer model"), "ollama::llama3:8b");
    expect((await saved()).nodeConfig).toEqual({
      passThreshold: 55,
      escalateModel: "org/mlx",
      escalateBackend: "mlx",
      criticModel: "llama3:8b",
      criticBackend: "ollama",
    });
  });

  it("router: routes are added, filled in and removed", async () => {
    await open(card({ nodeType: "router" }));
    expect(box.textContent).toContain("No routes yet");
    await click(button("+ Add route"));
    await click(button("+ Add route"));
    const labels = box.querySelectorAll<HTMLInputElement>(
      '[placeholder="label (e.g. code)"]',
    );
    await put(labels[0], "code");
    await put(labels[1], "prose");
    await put(box.querySelector('[placeholder^="when…"]')!, "it is code");
    await click(box.querySelectorAll('[title="Remove route"]')[1]);
    await put(field("Classifier model"), "ollama::llama3:8b");
    expect((await saved()).nodeConfig).toEqual({
      routes: [
        {
          label: "code",
          when: "it is code",
          model: null,
          backend: null,
          preset: null,
        },
      ],
      routerModel: "llama3:8b",
      routerBackend: "ollama",
    });
  });

  it("parallel: a list of tasks replaces the number of branches", async () => {
    await open(card({ nodeType: "parallel" }));
    await put(field("Branches"), "1");
    expect((await saved()).nodeConfig).toEqual({ members: 2 });
    await put(field("Branch prompts"), "One\nTwo");
    expect(field("Branches").disabled).toBe(true);
    await put(field("Branch prompts"), "");
    expect(field("Branches").disabled).toBe(false);
    expect((await saved()).nodeConfig!.branchPrompts).toBeNull();
  });
});

describe("CardForm: schedule", () => {
  it("weekly days are saved in order, and none selected cannot be saved", async () => {
    await open(card({ schedule: "weekly fri,mon 9:05" }));
    const day = (name: string) =>
      box.querySelector(`[role="checkbox"][aria-label="${name}"]`)!;
    expect(day("Mon").getAttribute("aria-checked")).toBe("true");
    expect(
      box.querySelector<HTMLInputElement>('[aria-label="Weekly time"]')!.value,
    ).toBe("09:05");
    await click(day("Sun"));
    expect((await saved()).schedule).toBe("weekly sun,mon,fri 09:05");
    for (const d of ["Sun", "Mon", "Fri"]) await click(day(d));
    expect(button("Save").disabled).toBe(true);
    expect(box.querySelector('[role="alert"]')!.textContent).toContain(
      "Use 'every 30m'",
    );
  });

  it("says once that it runs only while Froglips is open", async () => {
    await open(card());
    expect(box.textContent).not.toContain("while Froglips is open");
    for (const schedule of ["daily 09:00", "every 30m"]) {
      await open(card({ id: schedule, schedule }));
      expect(box.textContent!.split("while Froglips is open")).toHaveLength(2);
    }
    expect(box.textContent).toContain("your Mac is awake");
  });

  it("says when the card runs next", async () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 4, 10, 0), toFake: ["Date"] });
    await open(card({ schedule: "daily 09:00" }));
    expect(
      box.querySelector('[data-testid="wf-sched-next"]')!.textContent,
    ).toBe(`Next run: ${new Date(2027, 0, 5, 9, 0).toLocaleString()}`);
  });
});

describe("CardForm: tools", () => {
  const master = (label: string) =>
    box.querySelector<HTMLElement>(`[title="Select all ${label} tools"]`)!;

  it("turns single tools and whole groups on and off", async () => {
    await open(card({ tools: ["git_log"] }));
    await click(button("git_diff"));
    await click(button("git_log"));
    expect((await saved()).tools).toEqual(["git_diff"]);
    await click(master("Web"));
    expect((await saved()).tools).toEqual([
      "git_diff",
      "web_fetch",
      "web_search",
      "http_request",
    ]);
    await click(box.querySelector('[title="Deselect all Web tools"]')!);
    expect((await saved()).tools).toEqual(["git_diff"]);
  });

  it("keeps and lists a tool only this card has", async () => {
    await open(card({ tools: ["mcp__x__y"] }));
    expect(box.textContent).toContain("Set by this card");
    await click(master("Interactive"));
    expect((await saved()).tools).toEqual(["mcp__x__y", "ask_user"]);
  });

  it("remembers which groups are open", async () => {
    await open(card());
    const head = () => button("▸ Git") ?? button("▾ Git");
    expect(head().getAttribute("aria-expanded")).toBe("false");
    await click(head());
    expect(head().getAttribute("aria-expanded")).toBe("true");
    await act(async () => root.unmount());
    root = createRoot(box);
    await open(card());
    expect(head().getAttribute("aria-expanded")).toBe("true");
  });
});

describe("CardForm: trying the card", () => {
  it("runs the edited card, shows the text as it comes, and can be stopped", async () => {
    let write!: (t: string) => void;
    let signal!: AbortSignal;
    const onTest = vi.fn(
      (_c: WorkflowCard, _in: string, onDelta: (t: string) => void, s: AbortSignal) => {
        write = onDelta;
        signal = s;
        return new Promise<string>((_, no) =>
          s.addEventListener("abort", () => no(new Error("aborted"))),
        );
      },
    );
    await open(card(), { onTest });
    const out = () => box.querySelector('[data-testid="wf-test-output"]');
    await put(field("Agent name"), "Ada");
    await put(box.querySelector('[data-testid="wf-test-input"]')!, "sample");
    await click(button("Run test"));
    expect(onTest.mock.lastCall![0].name).toBe("Ada");
    expect(onTest.mock.lastCall![1]).toBe("sample");
    expect(out()!.textContent).toBe("Running…");
    await act(async () => write("one "));
    await act(async () => write("two"));
    expect(out()!.textContent).toBe("one two");
    await click(button("Stop test"));
    expect(signal.aborted).toBe(true);
    expect(box.querySelector('[data-testid="wf-test-error"]')).toBeNull();
    expect(button("Run test")).toBeTruthy();
  });

  it("stops when the form closes", async () => {
    let signal!: AbortSignal;
    const onTest = vi.fn(
      (_c: WorkflowCard, _in: string, _d: unknown, s: AbortSignal) => {
        signal = s;
        return new Promise<string>(() => {});
      },
    );
    await open(card(), { onTest });
    await click(button("Run test"));
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
  });
});

describe("CardForm: opening and closing", () => {
  const form = () => box.querySelector<HTMLElement>(".wf-form-card")!;

  it("flies in from where the card is and back on cancel", async () => {
    reducedMotion = false;
    await open(card(), { origin: { x: 10, y: 20, w: 210, h: 40 } });
    expect(form().style.getPropertyValue("--wf-fly-x")).toBe("115px");
    expect(form().style.getPropertyValue("--wf-fly-y")).toBe("40px");
    expect(form().style.getPropertyValue("--wf-fly-scale")).toBe("0.5");
    await act(async () => new Promise(requestAnimationFrame));
    expect(form().className).toContain("is-entered");
    await click(button("Cancel"));
    expect(form().className).toMatch(/is-leaving$/);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      form().dispatchEvent(new Event("transitionend"));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a new card fades out in place when it is saved", async () => {
    reducedMotion = false;
    await open(card(), { isNew: true });
    await click(button("Save"));
    expect(form().className).toContain("is-leaving-fade");
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => new Promise((r) => setTimeout(r, 420)));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("names the form for what is edited", async () => {
    await open(card());
    expect(box.querySelector(".wf-form-title")!.textContent).toBe("Edit agent");
    await open(card({ placed: false }));
    expect(box.querySelector(".wf-form-title")!.textContent).toBe("New agent");
  });
});
