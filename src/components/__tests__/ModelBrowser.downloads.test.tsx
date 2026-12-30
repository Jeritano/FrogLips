/** Downloads started in the model library outlive it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  off: [] as string[],
  listening: [] as (() => void)[],
  finish: () => {},
  listed: 0,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string) =>
    new Promise((resolve) =>
      m.listening.push(() => resolve(() => m.off.push(name))),
    ),
}));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    listAllModels: async () => {
      m.listed++;
      return { ollama: [], mlx: [], ollama_error: null, mlx_error: null };
    },
    nativeListGgufFiles: async () => [],
    systemInfo: async () => null,
    pullOllamaModel: () => new Promise<void>((r) => (m.finish = () => r())),
    stopDownload: async () => true,
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { ModelBrowser } from "../ModelBrowser";
import { OLLAMA } from "../model-browser/ollama-catalog";

let box: HTMLDivElement;
let root: Root;

async function open() {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () =>
    root.render(<ModelBrowser onClose={() => {}} onPulled={() => {}} />),
  );
  await act(async () => {
    const source = box.querySelector<HTMLSelectElement>(".mb-source-select")!;
    source.value = "catalog";
    source.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function close() {
  await act(async () => root.unmount());
  box.remove();
}
beforeEach(() => {
  m.off = [];
  m.listening = [];
});
afterEach(close);

describe("ModelBrowser downloads", () => {
  it("lists each catalog model once", async () => {
    await open();
    const ids = OLLAMA.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("removes listeners that register after it closed", async () => {
    await open();
    await close();
    await act(async () => m.listening.forEach((register) => register()));
    expect(m.off).toHaveLength(m.listening.length);
    await open();
  });

  it("still shows a running pull after being reopened", async () => {
    await open();
    const pull = () => box.querySelector<HTMLButtonElement>(".mb-pull-btn")!;
    await act(async () => pull().click());
    await close();
    await open();
    expect(pull().disabled).toBe(true);
    const before = m.listed;
    await act(async () => m.finish());
    expect(m.listed).toBeGreaterThan(before);
    expect(box.querySelector(".mb-pull-btn.done")).not.toBeNull();
  });
});
