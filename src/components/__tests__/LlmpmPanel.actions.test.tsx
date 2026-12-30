/** Finding, installing, serving and stopping a model through llmpm. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  update: vi.fn(),
  onProgress: (_: { payload: { repo: string; line: string } }) => {},
  api: {
    llmpmAvailable: vi.fn(),
    llmpmInstalledModels: vi.fn(),
    llmpmServeStatus: vi.fn(),
    llmpmInstall: vi.fn(),
    llmpmServe: vi.fn(),
    llmpmStop: vi.fn(),
    hfListModels: vi.fn(),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));
vi.mock("../../contexts/SettingsContext", () => {
  const get = async () => m.settings;
  return { useSettingsGetter: () => get, useUpdateSettings: () => m.update };
});
vi.mock("../../hooks/useTauriEvent", () => ({
  useTauriEvent: (_: string, fn: typeof m.onProgress) => {
    m.onProgress = fn;
  },
}));

import { LlmpmPanel } from "../LlmpmPanel";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
const byId = (id: string) =>
  box.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (text: string, within: ParentNode = box) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent === text)!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const draw = () => act(async () => root.render(<LlmpmPanel />));
const card = (id: string) =>
  [...box.querySelectorAll<HTMLElement>(".hfl-card")].find(
    (c) => c.querySelector(".hfl-card-id")!.textContent === id,
  )!;
async function search(text: string) {
  const input = byId("llmpm-search-input") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const stopped = { serving: false, repo: null, base_url: null };
const serving = {
  serving: true,
  repo: "org/here",
  base_url: "http://127.0.0.1:9000/v1",
};
const other = { id: "mine", name: "Mine", base_url: "http://x", model: "y" };

beforeEach(() => {
  vi.resetAllMocks();
  m.settings = { custom_backends: [other] };
  m.api.llmpmAvailable.mockResolvedValue({ available: true });
  m.api.llmpmInstalledModels.mockResolvedValue([
    { repo: "org/here", backend: "gguf" },
  ]);
  m.api.llmpmServeStatus.mockResolvedValue(stopped);
  m.api.hfListModels.mockResolvedValue({
    models: [
      {
        id: "org/here",
        pipeline_tag: "text-generation",
        library_name: "gguf",
        downloads: 2000,
        likes: 3,
      },
      { id: "org/new" },
    ],
  });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
});

describe("LlmpmPanel catalog", () => {
  it("says how to install llmpm when it is not there", async () => {
    m.api.llmpmAvailable.mockResolvedValue({
      available: false,
      reason: "in a folder that is not protected",
    });
    await draw();
    expect(box.textContent).toContain("llmpm not found.");
    expect(box.textContent).toContain("in a folder that is not protected");
    expect(byId("llmpm-search-input")).toBeNull();
  });

  it("starts with the most downloaded models and searches by name", async () => {
    await draw();
    expect(m.api.hfListModels).toHaveBeenLastCalledWith({
      limit: 60,
      sort: "downloads",
      filter: ["gguf"],
      full: true,
      search: "",
    });
    expect(card("org/here").textContent).toContain("text generation");
    expect(card("org/here").textContent).toContain("2k");
    await search(" qwen ");
    await click(button("Search"));
    expect(m.api.hfListModels).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "qwen" }),
    );
  });

  it("without the catalog a pasted name can still be installed", async () => {
    m.api.hfListModels.mockRejectedValue(new Error("offline"));
    await draw();
    expect(box.textContent).toContain("offline — paste an exact org/model");
    await search("org/here");
    expect(button("Install pasted")).toBeUndefined();
    await search("org/other ");
    await click(button("Install pasted"));
    expect(m.api.llmpmInstall).toHaveBeenCalledWith("org/other", "Q4_K_M");
  });
});

describe("LlmpmPanel install", () => {
  it("shows its progress, holds the other buttons, then lists the model", async () => {
    let done!: () => void;
    m.api.llmpmInstall.mockReturnValue(new Promise<void>((r) => (done = r)));
    await draw();
    await click(button("Install", card("org/new")));
    expect(byId("llmpm-progress")!.textContent).toBe("Starting install…");
    expect(button("Serve", card("org/here")).disabled).toBe(true);
    await act(async () =>
      m.onProgress({ payload: { repo: "org/new", line: "40%" } }),
    );
    expect(byId("llmpm-progress")!.textContent).toBe("40%");
    m.api.llmpmInstalledModels.mockResolvedValue([
      { repo: "org/here", backend: "gguf" },
      { repo: "org/new", backend: "gguf" },
    ]);
    await act(async () => done());
    expect(byId("llmpm-progress")).toBeNull();
    expect(button("Serve", card("org/new")).disabled).toBe(false);
    // A line that comes after the end does not bring the progress back.
    await act(async () =>
      m.onProgress({ payload: { repo: "org/new", line: "100%" } }),
    );
    expect(byId("llmpm-progress")).toBeNull();
  });

  it("says why it failed", async () => {
    m.api.llmpmInstall.mockRejectedValue(new Error("no such model"));
    await draw();
    await click(button("Install", card("org/new")));
    expect(byId("llmpm-error")!.textContent).toBe("no such model");
  });
});

describe("LlmpmPanel server", () => {
  it("a served model can be picked in the chat, and no longer once stopped", async () => {
    m.api.llmpmServe.mockResolvedValue(serving);
    await draw();
    m.api.llmpmServeStatus.mockResolvedValue(serving);
    await click(button("Serve", card("org/here")));
    const mine = {
      id: "llmpm-local",
      name: "llmpm · here",
      base_url: serving.base_url,
      model: "org/here",
      api_key: null,
      allow_lan: true,
    };
    expect(m.update).toHaveBeenLastCalledWith({
      custom_backends: [other, mine],
    });
    expect(byId("llmpm-serving")!.textContent).toContain("org/here");
    expect(button("Serving", card("org/here")).disabled).toBe(true);
    expect(byId("llmpm-installed")!.textContent).toContain("Serving org/here");

    m.settings = { custom_backends: [other, mine] };
    m.api.llmpmServeStatus.mockResolvedValue(stopped);
    await click(button("Stop"));
    expect(m.api.llmpmStop).toHaveBeenCalled();
    expect(m.update).toHaveBeenLastCalledWith({ custom_backends: [other] });
    expect(byId("llmpm-serving")).toBeNull();
  });

  it("notices a server that ended by itself", async () => {
    vi.useFakeTimers();
    m.api.llmpmServeStatus.mockResolvedValue(serving);
    await draw();
    expect(byId("llmpm-serving")).not.toBeNull();
    m.api.llmpmServeStatus.mockResolvedValue(stopped);
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(byId("llmpm-serving")).toBeNull();
    const asked = m.api.llmpmServeStatus.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(24000));
    expect(m.api.llmpmServeStatus).toHaveBeenCalledTimes(asked);
  });
});
