/** The Hugging Face search on its own; the commands are stubbed. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  HuggingFaceLibraryView,
  type HuggingFaceLibraryViewProps,
} from "../HuggingFaceLibraryView";
import { hfQueries, setHfAnswers } from "./hf-command-stub";

vi.mock("../../lib/tauri-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/tauri-api")>();
  const { hfCommands } = await import("./hf-command-stub");
  return { ...real, api: { ...real.api, ...hfCommands } };
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const model = (id: string, tags: string[]) => ({
  id,
  tags,
  downloads: 1200,
  likes: 4,
});
const MLX = model("mlx-community/Llama-3B", ["mlx"]);
const GGUF = model("bartowski/Mistral-7B-GGUF", ["gguf", "license:mit"]);
const PLAIN = { ...model("meta/Big-70B", ["transformers"]), gated: "manual" };

describe("HuggingFaceLibraryView", () => {
  let box: HTMLDivElement;
  let root: Root;
  let props: HuggingFaceLibraryViewProps;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    box = document.createElement("div");
    document.body.appendChild(box);
    root = createRoot(box);
    props = {
      installedMlxIds: new Set(),
      installedOllamaIds: new Set(),
      onPull: vi.fn(),
      onPullOllama: vi.fn(),
      onStop: vi.fn(),
      onRequestRemove: vi.fn(),
      onOpenHf: vi.fn(),
      onAbliterate: vi.fn(),
      pulling: null,
      pullProgress: null,
      done: new Set(),
      errors: new Map(),
      confirmDelete: null,
      gguf: {
        installed: [],
        trees: new Map(),
        downloads: new Set(),
        progress: new Map(),
        deleting: null,
        onToggleRepo: vi.fn(),
        onDownloadFile: vi.fn(),
        onDeleteFile: vi.fn(),
      },
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
  });

  const at = <T extends HTMLElement = HTMLElement>(id: string) =>
    box.querySelector<T>(`[data-testid="${id}"]`);
  const cards = () => [
    ...box.querySelectorAll<HTMLElement>('[data-testid="hf-model-card"]'),
  ];
  const button = (el: Element | null, text: string) =>
    [...(el?.querySelectorAll("button") ?? [])].find((b) =>
      b.textContent?.includes(text),
    );
  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  }
  async function show(extra: Partial<HuggingFaceLibraryViewProps> = {}) {
    props = { ...props, ...extra };
    await act(async () => root.render(<HuggingFaceLibraryView {...props} />));
    await settle();
  }
  async function click(el: Element | null | undefined) {
    expect(el).toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await settle();
  }
  async function type(el: HTMLInputElement | null, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(el, value);
      el!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
  }

  it("shows the models and the site's own count", async () => {
    setHfAnswers({ models: [MLX, GGUF, PLAIN], total: 36987 });
    await show();
    expect(cards()).toHaveLength(3);
    expect(at("hfl-total")?.textContent).toBe((36987).toLocaleString());
    expect(at("hfl-skeleton")).toBeNull();
    expect(hfQueries).toHaveLength(1);
    expect(cards()[1].textContent).toContain("mit");
    expect(cards()[2].textContent).toContain("must accept terms");
  });

  it("has the site apply each filter, and clears them all", async () => {
    setHfAnswers({ models: [GGUF] });
    await show();
    await click(at("hfl-pill-gguf"));
    await click(at("hfl-pill-ollama"));
    await click(at("hfl-pill-text-generation"));
    await click(at("hfl-inference-toggle"));
    await type(at<HTMLInputElement>("model-search"), "coder");
    await type(at<HTMLInputElement>("hfl-author"), "Qwen");
    await type(at<HTMLInputElement>("hfl-tag"), "custom-tag");
    await act(async () => at("hfl-tag")!.closest("form")!.requestSubmit());
    await act(async () => {
      const sort = at<HTMLSelectElement>("hfl-sort")!;
      sort.value = "downloads";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(hfQueries[hfQueries.length - 1]).toMatchObject({
      search: "coder",
      author: "Qwen",
      filter: ["gguf", "custom-tag"],
      apps: ["ollama"],
      task: "text-generation",
      inference: true,
      sort: "downloads",
    });
    await click(at("hfl-clear"));
    expect(hfQueries[hfQueries.length - 1]).toMatchObject({
      search: "",
      author: "",
      filter: [],
      apps: [],
      task: null,
      inference: false,
      sort: "downloads",
    });
  });

  it("goes on where the last page ended", async () => {
    setHfAnswers({ models: [MLX], more: [MLX, GGUF] });
    await show();
    await click(at("hfl-load-more"));
    expect(hfQueries[hfQueries.length - 1]?.cursor).toBe("page-2");
    expect(cards()).toHaveLength(2);
    expect(at("hfl-load-more")).toBeNull();
  });

  it("says why a search failed and tries again", async () => {
    setHfAnswers({ error: "Hugging Face returned HTTP 503" });
    await show();
    expect(box.querySelector(".hfl-error")?.textContent).toContain("503");
    setHfAnswers({ models: [MLX] });
    await click(button(box.querySelector(".hfl-error"), "Retry"));
    expect(cards()).toHaveLength(1);
    expect(box.querySelector(".hfl-error")).toBeNull();
  });

  it("offers what each format allows", async () => {
    setHfAnswers({ models: [MLX, GGUF, PLAIN] });
    await show();
    await click(button(cards()[0], "Download"));
    expect(props.onPull).toHaveBeenCalledWith(MLX.id);
    await click(button(cards()[1], "View files"));
    expect(props.gguf.onToggleRepo).toHaveBeenCalledWith(GGUF.id);
    await click(button(cards()[2], "Find versions"));
    expect(hfQueries[hfQueries.length - 1]?.filter).toEqual([
      `base_model:quantized:${PLAIN.id}`,
    ]);
    await show({ pulling: MLX.id });
    await click(button(cards()[0], "Stop"));
    expect(props.onStop).toHaveBeenCalledWith(MLX.id);
  });

  it("downloads a file into Ollama or saves it on this Mac", async () => {
    setHfAnswers({ models: [GGUF] });
    const one = "Mistral-7B.Q4_K_M.gguf";
    const part = "Q8/Mistral-7B.Q8_0-00001-of-00002.gguf";
    const file = (path: string) => ({ type: "file" as const, path, size: 2e9 });
    const gguf = {
      ...props.gguf,
      trees: new Map([[GGUF.id, [file(one), file(part)]]]),
    };
    await show({ gguf });
    await click(at(`gguf-ollama-${GGUF.id}-${one}`));
    expect(props.onPullOllama).toHaveBeenCalledWith(`hf.co/${GGUF.id}:Q4_K_M`);
    expect(at(`gguf-ollama-${GGUF.id}-${part}`)).toBeNull();
    await click(at(`gguf-download-${GGUF.id}-${part}`));
    expect(gguf.onDownloadFile).toHaveBeenCalledWith(GGUF.id, part);

    await show({
      installedOllamaIds: new Set([`hf.co/${GGUF.id}:q4_k_m`]),
      gguf: { ...gguf, downloads: new Set([`${GGUF.id}/${part}`]) },
    });
    expect(at(`gguf-file-${GGUF.id}-${one}`)?.textContent).toContain(
      "in Ollama",
    );
    await click(at(`gguf-download-${GGUF.id}-${part}`));
    expect(props.onStop).toHaveBeenCalledWith(`${GGUF.id}/${part}`);
  });

  it("offers no second download while one is running", async () => {
    setHfAnswers({ models: [MLX] });
    await show({ pulling: "org/something-else" });
    expect(button(cards()[0], "Download")?.disabled).toBe(true);
  });
});
