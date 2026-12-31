import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({
  api: {
    modelMetadata: vi.fn(async (model: string): Promise<unknown> =>
      model === "muse"
        ? {
            context_length: 1_048_576,
            max_context: 1_048_576,
            thinks: true,
            thinking_levels: ["low", "medium", "high", "xhigh"],
            thinking_default: "xhigh",
          }
        : { context_length: 8_192 },
    ),
    settingsSet: vi.fn(async (p: unknown) => p),
    ollamaFitWindow: vi.fn(async () => {}),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api }));

import { prefetchContextLength } from "../../lib/model-context-lookup";
import { setModelOptions } from "../../lib/model-options";
import {
  contextSizes,
  ModelOptionsPicker,
  thinkingChoices,
  thinkingLabel,
} from "../ModelOptionsPicker";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  setModelOptions(null);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(model: string) {
  await prefetchContextLength(model, { backend: "ollama" });
  act(() => root.render(<ModelOptionsPicker backend="ollama" model={model} />));
}
const menu = (id: string) => host.querySelector<HTMLSelectElement>(`[data-testid="${id}"]`);
const lines = (id: string) => [...(menu(id)?.options ?? [])].map((o) => o.textContent);
const choose = (id: string, v: string) =>
  act(async () => {
    const s = menu(id)!;
    s.value = v;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("ModelOptionsPicker", () => {
  it("offers every size up to the model's own, and its thinking levels", async () => {
    await show("muse");
    expect(lines("context-size-select")).toEqual([
      "Context: 64K (default)",
      ...["8K", "16K", "32K", "128K", "256K", "512K", "1M"].map((n) => `Context: ${n}`),
    ]);
    expect(lines("thinking-select")).toEqual([
      "Thinking: Full (default)",
      ...["Off", "Low", "Medium", "High"].map((n) => `Thinking: ${n}`),
    ]);
  });

  it("saves the choice for that model and frees a copy with another size", async () => {
    await show("muse");
    await choose("context-size-select", "524288");
    expect(api.settingsSet).toHaveBeenCalledWith({
      model_options: { "ollama:muse": { context_tokens: 524_288 } },
    });
    expect(api.ollamaFitWindow).toHaveBeenCalledTimes(1);
    await choose("thinking-select", "off");
    expect(api.settingsSet).toHaveBeenLastCalledWith({
      model_options: { "ollama:muse": { thinking: "off" } },
    });
    expect(api.ollamaFitWindow).toHaveBeenCalledTimes(1);
  });

  it("shows nothing to choose for a small model that does not think", async () => {
    await show("tiny");
    expect(menu("context-size-select")).toBeNull();
    expect(menu("thinking-select")).toBeNull();
  });
});

describe("the choices", () => {
  it("never go past the model, and keep an odd maximum", () => {
    expect(contextSizes(200_000, 65_536).slice(-2)).toEqual([131_072, 200_000]);
    expect(contextSizes(32_768, 65_536, 1_000_000).pop()).toBe(32_768);
  });

  it("offer Off for a hosted model only when it lists it", () => {
    expect(thinkingChoices(["low", "max"], false)).toEqual(["low", "max"]);
    expect(thinkingChoices(["off", "low"], false)).toEqual(["off", "low"]);
    expect(thinkingChoices([], true)).toEqual(["off"]);
    expect(thinkingLabel("max", ["low", "max"])).toBe("Full");
  });
});
