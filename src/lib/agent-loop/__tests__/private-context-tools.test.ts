import { beforeEach, describe, expect, it, vi } from "vitest";

const { recallSpy } = vi.hoisted(() => ({
  recallSpy: vi.fn(async () => [
    { id: 1, content: "User's dog is called Rex", tags: "", scope: "global" },
  ]),
}));

vi.mock("../../tauri-api", () => ({ api: {} }));
vi.mock("../../memory-client", () => ({
  recall: recallSpy,
  saveMemory: vi.fn(),
}));

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
});

import { executeTool } from "../dispatch";
import { registerCustomBackendHosts } from "../../model-locality";

const KEY = "froglips.cloudShare.memories";
const recallMemory = (opts: { backend?: string; model?: string }) =>
  executeTool("recall_memory", { query: "dog" }, opts).then((r) => JSON.parse(r));

describe("recall_memory and the cloud-sharing switches", () => {
  beforeEach(() => {
    recallSpy.mockClear();
    localStorage.removeItem(KEY);
    registerCustomBackendHosts([
      { id: "lan", base_url: "http://192.168.1.20:8000/v1" },
      { id: "here", base_url: "http://127.0.0.1:1234/v1" },
    ]);
  });

  it("returns memories to a model on this Mac", async () => {
    const out = await recallMemory({ backend: "ollama", model: "llama3:8b" });
    expect(out.ok).toBe(true);
    expect(out.memories[0].content).toContain("Rex");
    const loopback = await recallMemory({ backend: "custom", model: "here" });
    expect(loopback.ok).toBe(true);
  });

  it.each([
    ["an Ollama cloud tag", { backend: "ollama", model: "glm-4.6:cloud" }],
    ["OpenRouter", { backend: "openrouter", model: "x/y" }],
    ["a custom backend on another machine", { backend: "custom", model: "lan" }],
  ])("withholds memories from %s while sharing is off", async (_n, opts) => {
    const out = await recallMemory(opts);
    expect(out.ok).toBe(false);
    expect(out.kind).toBe("not_shared");
    expect(recallSpy).not.toHaveBeenCalled();
  });

  it("returns memories to a cloud model once the user switched sharing on", async () => {
    localStorage.setItem(KEY, "1");
    const out = await recallMemory({ backend: "ollama", model: "glm-4.6:cloud" });
    expect(out.ok).toBe(true);
    expect(recallSpy).toHaveBeenCalledTimes(1);
  });
});
