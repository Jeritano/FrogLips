/** Files of a Hugging Face model, opened and downloaded from the model browser. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// Loaded up front so the lazy view resolves at once.
import "../HuggingFaceLibraryView";

vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

vi.mock("../../lib/tauri-api", async () => {
  const { hfCommands } = await import("./hf-command-stub");
  return {
    api: {
      ...hfCommands,
      listAllModels: async () => ({
        ollama: [],
        mlx: [],
        ollama_error: null,
        mlx_error: null,
      }),
      nativeListGgufFiles: async () => [],
      agentNativeDownloadGguf: vi.fn(async () => "/tmp/fake.gguf"),
      pullOllamaModel: vi.fn(async () => "ok"),
      stopDownload: vi.fn(async () => true),
    },
  };
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { api } from "../../lib/tauri-api";
import { ModelBrowser } from "../ModelBrowser";
import { hfFileRequests, setHfAnswers } from "./hf-command-stub";

const REPO = "bartowski/Llama-3B-GGUF";
const Q4 = "Llama-3B.Q4_K_M.gguf";
const Q8 = "Q8_0/Llama-3B.Q8_0.gguf";

describe("ModelBrowser — GGUF files", () => {
  let box: HTMLDivElement;
  let root: Root;
  const at = (id: string) => box.querySelector(`[data-testid="${id}"]`);
  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  }
  async function click(el: Element | null | undefined) {
    expect(el).toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await settle();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setHfAnswers({
      models: [{ id: REPO, downloads: 1, likes: 1, tags: ["gguf"] }],
      files: [
        { type: "file", path: Q4, size: 2_100_000_000 },
        { type: "directory", path: "Q8_0", size: 0 },
        { type: "file", path: Q8, size: 3_500_000_000 },
        { type: "file", path: "README.md", size: 1234 },
      ],
    });
    box = document.createElement("div");
    document.body.appendChild(box);
    root = createRoot(box);
    await act(async () =>
      root.render(<ModelBrowser onClose={() => {}} onPulled={() => {}} />),
    );
    await act(async () => {
      const source = box.querySelector<HTMLSelectElement>(".mb-source-select")!;
      source.value = "hf";
      source.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    await click(
      [...at(`hfl-action-${REPO}`)!.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("View files"),
      ),
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
  });

  it("lists the model's .gguf files, those in folders too", () => {
    expect(hfFileRequests).toEqual([REPO]);
    const rows = [...box.querySelectorAll('[data-testid^="gguf-file-"]')];
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual([
      `gguf-file-${REPO}-${Q4}`,
      `gguf-file-${REPO}-${Q8}`,
    ]);
  });

  it("downloads the file that was picked", async () => {
    await click(at(`gguf-download-${REPO}-${Q8}`));
    expect(api.agentNativeDownloadGguf).toHaveBeenCalledWith(REPO, Q8);
    await click(at(`gguf-ollama-${REPO}-${Q4}`));
    expect(api.pullOllamaModel).toHaveBeenCalledWith(`hf.co/${REPO}:Q4_K_M`);
  });

  it("closes the list again", async () => {
    await click(
      [...at(`hfl-action-${REPO}`)!.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("2 files"),
      ),
    );
    expect(box.querySelector('[data-testid^="gguf-file-"]')).toBeNull();
  });

  it("keeps a list closed that was still loading, and drops old progress", async () => {
    const toggle = () =>
      [...at(`hfl-action-${REPO}`)!.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-expanded") !== null,
      );
    await click(toggle()); // close
    let answer: (v: unknown) => void = () => {};
    const files = vi
      .spyOn(api, "hfRepoFiles")
      .mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    await click(toggle()); // open, still loading
    await click(toggle()); // close again
    await act(async () =>
      answer([{ type: "file", path: Q4, size: 2_100_000_000 }]),
    );
    expect(box.querySelector('[data-testid^="gguf-file-"]')).toBeNull();
    files.mockRestore();
  });
});
