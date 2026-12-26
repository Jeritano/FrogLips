/** A serve outlives the panel, and installed models are always listed. */
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

const m = vi.hoisted(() => ({
  fail: (_: Error) => {},
  searches: [] as ((hits: unknown[]) => void)[],
}));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    llmpmAvailable: async () => ({ available: true }),
    llmpmInstalledModels: async () => [{ repo: "org/model", backend: "gguf" }],
    llmpmServeStatus: async () => ({ serving: false, repo: null }),
    llmpmServe: () => new Promise((_, reject) => (m.fail = reject)),
    hfListModels: () =>
      new Promise((resolve) =>
        m.searches.push((models) => resolve({ models })),
      ),
  },
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsGetter: () => async () => ({}),
  useUpdateSettings: () => async () => {},
}));
vi.mock("../../hooks/useTauriEvent", () => ({ useTauriEvent: () => {} }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { LlmpmPanel } from "../LlmpmPanel";

async function open() {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  await act(async () => root.render(<LlmpmPanel />));
  const serve = () =>
    box.querySelector<HTMLButtonElement>(
      '[data-testid="llmpm-installed"] button',
    )!;
  const close = async () => {
    await act(async () => root.unmount());
    box.remove();
  };
  return { box, serve, close };
}

describe("LlmpmPanel", () => {
  it("shows a serve started before it was reopened, and clears its progress on failure", async () => {
    const first = await open();
    await act(async () => first.serve().click());
    await first.close();

    const again = await open();
    expect(again.serve().disabled).toBe(true);
    expect(again.box.textContent).toContain("Starting server");
    await act(async () => m.fail(new Error("no memory")));
    expect(again.box.textContent).toContain("no memory");
    expect(again.box.textContent).not.toContain("Starting server");
    expect(again.serve().disabled).toBe(false);
    await again.close();
  });

  it("keeps the newest search when an older one answers late", async () => {
    m.searches = [];
    const panel = await open();
    const input = panel.box.querySelector<HTMLInputElement>(
      '[data-testid="llmpm-search-input"]',
    )!;
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await act(async () => m.searches[1]([{ id: "org/newer" }]));
    await act(async () => m.searches[0]([{ id: "org/older" }]));
    expect(panel.box.textContent).toContain("org/newer");
    expect(panel.box.textContent).not.toContain("org/older");
    await panel.close();
  });
});
