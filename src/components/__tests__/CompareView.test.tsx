import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Message, ServerStatus } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const run = vi.fn(async () => undefined);
const abort = vi.fn();
const shown = vi.hoisted(() => ({ columns: [] as unknown[] }));
vi.mock("../../hooks/useCompare", () => ({
  useCompare: () => ({ columns: shown.columns, running: false, run, abort }),
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsField: () => [],
}));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    listAllModels: vi.fn(async () => ({
      mlx: [],
      ollama: [
        { id: "llama3:8b", name: "llama3:8b", remote: false },
        { id: "gpt-oss:120b-cloud", name: "gpt-oss:120b-cloud" },
      ],
    })),
  },
}));

import { CompareView, compareContext } from "../CompareView";
import { registerRemoteOllamaModels } from "../../lib/model-locality";

// What the real model listing records: llama3:8b runs on this Mac.
registerRemoteOllamaModels([{ id: "llama3:8b", remote: false }]);

const STATUS = { running: true, model: "llama3:8b", backend: "ollama" } as ServerStatus;
const HISTORY = [
  { id: 1, role: "user", content: "private question" },
  { id: 2, role: "tool", content: "file contents" },
  { id: 3, role: "assistant", content: "answer" },
] as unknown as Message[];

async function mount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(
      <CompareView status={STATUS} history={HISTORY} params={{}} onClose={() => {}} />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  const chips = [...el.querySelectorAll<HTMLButtonElement>(".compare-chip")];
  return { el, root, chips };
}

async function pickBothAndRun(el: HTMLElement, chips: HTMLButtonElement[]) {
  await act(async () => chips[0].click());
  await act(async () => chips[1].click());
  const input = el.querySelector<HTMLTextAreaElement>('[data-testid="compare-input"]')!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    set.call(input, "test prompt");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    el.querySelector<HTMLButtonElement>('[data-testid="compare-run"]')!.click(),
  );
}

describe("CompareView", () => {
  it("marks Ollama cloud models and sends only the prompt by default", async () => {
    run.mockClear();
    const { el, root, chips } = await mount();
    expect(chips.map((c) => c.textContent)).toEqual(["llama3:8b", "☁ gpt-oss:120b-cloud"]);
    await pickBothAndRun(el, chips);
    expect(run).toHaveBeenCalledTimes(1);
    expect((run.mock.calls[0] as unknown[])[2]).toEqual([]);
    act(() => root.unmount());
  });

  it("includes the conversation (without tool results) only when asked, naming the cloud provider", async () => {
    run.mockClear();
    const { el, root, chips } = await mount();
    const box = el.querySelector<HTMLInputElement>(
      '[data-testid="compare-include-chat"] input',
    )!;
    await act(async () => box.click());
    await pickBothAndRun(el, chips);
    expect(el.querySelector('[data-testid="compare-cloud-warning"]')?.textContent).toContain(
      "Ollama Cloud",
    );
    const sent = (run.mock.calls[0] as unknown[])[2] as Message[];
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant"]);
    act(() => root.unmount());
  });

  it("compareContext drops tool rows", () => {
    expect(compareContext(HISTORY)).toHaveLength(2);
  });

  it("compareContext drops agent tool calls and their arguments", () => {
    const agentRun = [
      { id: 1, conversation_id: 1, role: "user", content: "write it" },
      {
        conversation_id: 1,
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "write_file", arguments: '{"content":"secret"}' } },
        ],
      },
      { conversation_id: 1, role: "tool", tool_call_id: "c1", content: "ok" },
      {
        conversation_id: 1,
        role: "assistant",
        content: "Let me check.",
        tool_calls: [
          { id: "c2", type: "function", function: { name: "web_fetch", arguments: '{"url":"https://x"}' } },
        ],
      },
      { conversation_id: 1, role: "tool", tool_call_id: "c2", content: "page" },
      { id: 4, conversation_id: 1, role: "assistant", content: "Done." },
    ] as unknown as Message[];
    const ctx = compareContext(agentRun);
    expect(ctx.map((m) => [m.role, m.content])).toEqual([
      ["user", "write it"],
      ["assistant", "Let me check."],
      ["assistant", "Done."],
    ]);
    expect(ctx.some((m) => m.tool_calls || m.tool_call_id)).toBe(false);
    expect(JSON.stringify(ctx)).not.toContain("secret");
  });

  it("shows characters that reorder a column's text or error as marks", async () => {
    const rlo = String.fromCodePoint(0x202e);
    const pdf = String.fromCodePoint(0x202c);
    shown.columns = [
      { key: "a", label: "A", model: "m", backend: "ollama", state: "done", text: `run ${rlo}hs.x${pdf} now` },
      { key: "b", label: "B", model: "m", backend: "ollama", state: "error", text: "", error: `bad ${rlo}gnirts` },
    ];
    const { el, root } = await mount();
    const cols = [...el.querySelectorAll('[data-testid="compare-col"]')];
    expect(cols).toHaveLength(2);
    expect(cols[0].querySelector(".compare-col-text")!.textContent).toBe("run hs.x now");
    expect(cols[1].querySelector(".compare-col-error")!.textContent).toBe("bad gnirts");
    const marks = [...el.querySelectorAll(".hidden-char-mark")].map((m) => m.getAttribute("data-hidden"));
    expect(marks).toEqual(["⟦RLO⟧", "⟦PDF⟧", "⟦RLO⟧"]);
    expect(/[\u202A-\u202E\u2066-\u2069]/.test(el.textContent ?? "")).toBe(false);
    shown.columns = [];
    act(() => root.unmount());
  });

  it("draws ordinary column text as it is", async () => {
    shown.columns = [
      { key: "a", label: "A", model: "m", backend: "ollama", state: "done", text: "plain answer" },
    ];
    const { el, root } = await mount();
    expect(el.querySelector(".compare-col-text")!.textContent).toBe("plain answer");
    expect(el.querySelector(".hidden-char-mark")).toBeNull();
    shown.columns = [];
    act(() => root.unmount());
  });
});

describe("CompareView on leaving", () => {
  it("stops its streams", async () => {
    abort.mockClear();
    const { root } = await mount();
    expect(abort).not.toHaveBeenCalled();
    act(() => root.unmount());
    expect(abort).toHaveBeenCalled();
  });
});
