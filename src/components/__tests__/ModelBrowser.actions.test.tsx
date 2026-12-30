/** Removing, pulling, switching source and what the Hugging Face view gets. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HuggingFaceLibraryViewProps } from "../HuggingFaceLibraryView";

const m = vi.hoisted(() => ({
  hf: [] as unknown[],
  emit: {} as Record<string, (payload: unknown) => void>,
  api: {
    listAllModels: vi.fn(async () => ({
      ollama: [{ id: "llama3.2:3b", size_bytes: 2e9 }],
      mlx: [{ id: "mlx-community/a", size_bytes: 1e9 }],
      ollama_error: null as string | null,
      mlx_error: null,
    })),
    nativeListGgufFiles: vi.fn(async () => [
      { repo: "r/g", filename: "x.Q4_K_M.gguf", size_bytes: 5 },
    ]),
    systemInfo: async () => null,
    deleteOllamaModel: vi.fn(async (_id: string) => undefined),
    deleteMlxModel: vi.fn(async (_id: string) => undefined),
    nativeDeleteGguf: vi.fn(async (_r: string, _f: string) => undefined),
    pullOllamaModel: vi.fn(async (_id: string) => undefined),
    pullHfModel: vi.fn(async (_id: string) => undefined),
    stopDownload: vi.fn(async (_id: string) => true),
    openExternal: vi.fn(async (_url: string) => undefined),
    openrouterListModels: async () => [
      { id: "or/one", name: "One", description: "", context_length: 1 },
    ],
    openrouterHasKey: async () => true,
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    m.emit[name] = (payload) => fn({ payload });
    return () => {};
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));
vi.mock("../HuggingFaceLibraryView", () => ({
  HuggingFaceLibraryView: (props: unknown) => {
    m.hf.push(props);
    return <div data-testid="hf-view" />;
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { ModelBrowser } from "../ModelBrowser";

let box: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onPulled = vi.fn();
const onSelectOpenRouter = vi.fn();

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r));
  });
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await settle();
};
const source = async (value: string) => {
  await act(async () => {
    const s = box.querySelector<HTMLSelectElement>(".mb-source-select")!;
    s.value = value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};
const search = () =>
  box.querySelector<HTMLInputElement>('[data-testid="model-search"]');
const card = (text: string) =>
  [...box.querySelectorAll<HTMLElement>(".mb-card")].find((c) =>
    c.textContent!.includes(text),
  )!;
const hf = () => m.hf[m.hf.length - 1] as HuggingFaceLibraryViewProps;

beforeEach(async () => {
  vi.clearAllMocks();
  m.hf = [];
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () =>
    root.render(
      <ModelBrowser
        onClose={onClose}
        onPulled={onPulled}
        onSelectOpenRouter={onSelectOpenRouter}
      />,
    ),
  );
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("ModelBrowser actions", () => {
  it("removes a model after a second click, for every kind", async () => {
    expect(box.querySelector("option")!.textContent).toBe("Installed (3)");
    expect(m.api.nativeListGgufFiles).toHaveBeenCalledTimes(1);
    for (const [name, remove, args] of [
      ["llama3.2:3b", m.api.deleteOllamaModel, ["llama3.2:3b"]],
      ["mlx-community/a", m.api.deleteMlxModel, ["mlx-community/a"]],
      ["x.Q4_K_M.gguf", m.api.nativeDeleteGguf, ["r/g", "x.Q4_K_M.gguf"]],
    ] as const) {
      onPulled.mockClear();
      const button = () => card(name).querySelector(".mb-delete-btn");
      await click(button());
      expect(remove).not.toHaveBeenCalled();
      expect(button()!.textContent).toBe("Click again to confirm");
      await click(button());
      expect(remove).toHaveBeenCalledWith(...args);
      expect(onPulled).toHaveBeenCalledTimes(1);
      expect(button()!.textContent).toContain("Remove");
    }
    expect(m.api.listAllModels).toHaveBeenCalledTimes(3);
  });

  it("shows on its card why a model could not be removed", async () => {
    m.api.deleteOllamaModel.mockRejectedValueOnce("in use");
    const button = () => card("llama3.2:3b").querySelector(".mb-delete-btn");
    await click(button());
    await click(button());
    expect(card("llama3.2:3b").textContent).toContain("in use");
    expect(onPulled).not.toHaveBeenCalled();
    await click(button());
    await click(button());
    expect(card("llama3.2:3b").textContent).not.toContain("in use");
  });

  it("reads the lists again on Retry", async () => {
    m.api.listAllModels.mockRejectedValueOnce("no ollama");
    await source("catalog");
    await source("installed");
    expect(box.querySelector('[role="alert"]')!.textContent).toContain(
      "no ollama",
    );
    await click(box.querySelector(".mb-retry-btn"));
    expect(box.querySelector('[role="alert"]')).toBeNull();
  });

  it("empties the filter when the source changes, and has none for Hugging Face", async () => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(search()!, "mlx");
      search()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(box.querySelectorAll(".mb-card")).toHaveLength(1);
    await source("catalog");
    expect(search()!.value).toBe("");
    expect(search()!.placeholder).toBe("Filter curated catalog…");
    await source("hf");
    expect(search()).toBeNull();
    expect(box.querySelector('[data-testid="hf-view"]')).not.toBeNull();
  });

  it("shows the progress of an Ollama pull, then the reason it failed", async () => {
    let fail: (why: string) => void = () => {};
    m.api.pullOllamaModel.mockImplementationOnce(
      () => new Promise((_, no) => (fail = no)),
    );
    await source("catalog");
    const first = () => box.querySelector(".mb-ollama-card:not(.installed)")!;
    await click(first().querySelector(".mb-pull-btn"));
    const id = m.api.pullOllamaModel.mock.calls[0][0];
    await act(async () =>
      m.emit["ollama-pull-progress"]({
        name: id,
        status: "pulling layers",
        percent: 12,
      }),
    );
    expect(first().querySelector(".mb-pull-status")!.textContent).toBe(
      "pulling layers",
    );
    await act(async () => fail("no space"));
    expect(first().textContent).toContain("no space");
    expect(first().querySelector(".mb-pull-status")).toBeNull();
    expect(onPulled).not.toHaveBeenCalled();
  });

  it("gives the Hugging Face cards handlers that never change", async () => {
    await source("hf");
    const before = hf();
    expect(before.installedMlxIds.has("mlx-community/a")).toBe(true);
    await act(async () => before.onPull("mlx-community/b"));
    await settle();
    expect(m.api.pullHfModel).toHaveBeenCalledWith("mlx-community/b");
    expect(hf().done.has("mlx-community/b")).toBe(true);
    for (const k of ["onPull", "onStop", "onRequestRemove", "onOpenHf"] as const)
      expect(hf()[k]).toBe(before[k]);
    expect(hf().gguf.onToggleRepo).toBe(before.gguf.onToggleRepo);

    await act(async () => before.onStop("mlx-community/b"));
    expect(m.api.stopDownload).toHaveBeenCalledWith("mlx-community/b");
    await act(async () => before.onRequestRemove("mlx-community/a"));
    expect(hf().confirmDelete).toBe("mlx-community/a");
    await act(async () => before.onRequestRemove("mlx-community/a"));
    expect(m.api.deleteMlxModel).toHaveBeenCalledWith("mlx-community/a");

    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    m.api.openExternal.mockRejectedValueOnce("no app");
    await act(async () => before.onOpenHf("a/b"));
    expect(opened).toHaveBeenCalledWith(
      "https://huggingface.co/a/b",
      "_blank",
      "noreferrer",
    );
    opened.mockRestore();
  });

  it("hands an OpenRouter model over and closes", async () => {
    await source("openrouter");
    await click(box.querySelector(".openrouter-row"));
    expect(onSelectOpenRouter).toHaveBeenCalledWith("or/one");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides the window's top bar only while it is open", async () => {
    const top = document.documentElement.classList;
    expect(top.contains("chrome-hidden")).toBe(true);
    await act(async () => root.unmount());
    expect(top.contains("chrome-hidden")).toBe(false);
    root = createRoot(box);
  });
});
