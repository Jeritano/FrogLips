import { beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({
  api: { modelMetadata: vi.fn(), settingsGet: vi.fn(), ollamaFitWindow: vi.fn() },
}));
vi.mock("../tauri-api", () => ({ api }));

import {
  forgetCustomContextLengths,
  prefetchContextLength,
  defaultWindowTokens,
  firstAnswerMs,
  fitOllamaWindow,
  modelDetails,
  runContextTokens,
  windowTokens,
} from "../model-context-lookup";
import { ollamaThink, setModelOptions, withModelOptions } from "../model-options";

const reports = (n: number | null) =>
  api.modelMetadata.mockResolvedValue({
    context_length: n,
    vision: null,
    source: "",
  });

beforeEach(() => {
  vi.clearAllMocks();
  setModelOptions(null);
  api.settingsGet.mockResolvedValue({
    custom_backends: [
      { id: "groq", base_url: "https://api.groq.com/openai", model: "x-9" },
      { id: "here", base_url: "http://127.0.0.1:8080", model: "x-9" },
    ],
  });
});

describe("runContextTokens", () => {
  it("gives a hosted model its real window, up to the ceiling", async () => {
    reports(1_048_576);
    expect(await runContextTokens("kimi-k3:cloud", "ollama")).toBe(131_072);
    reports(100_000);
    expect(await runContextTokens("a/b", "openrouter")).toBe(100_000);
    expect(api.modelMetadata).toHaveBeenLastCalledWith("a/b", "openrouter");
  });

  it("does not squeeze a hosted model that reports nothing into 8k", async () => {
    reports(null);
    expect(await runContextTokens("new/model", "openrouter")).toBe(32_768);
    expect(await runContextTokens("new-1:cloud", "ollama")).toBe(32_768);
  });

  it("keeps a local model within this Mac's memory", async () => {
    reports(262_144);
    expect(await runContextTokens("coder:30b", "ollama")).toBe(65_536);
    expect(await runContextTokens("org/coder", "mlx")).toBe(65_536);
    reports(4_096);
    expect(await runContextTokens("small:1b", "ollama")).toBe(4_096);
  });

  it("leaves MLX and built-in models without a report to the runner", async () => {
    reports(null);
    expect(await runContextTokens("org/unknown", "mlx")).toBeUndefined();
  });

  it("asks once and remembers the answer", async () => {
    reports(200_000);
    await runContextTokens("big:cloud", "ollama");
    await runContextTokens("big:cloud", "ollama");
    expect(api.modelMetadata).toHaveBeenCalledTimes(1);
    expect(modelDetails("big:cloud", "ollama")?.max).toBe(200_000);
  });
});

describe("what is remembered", () => {
  it("does not ask again at once when a backend gives no size", async () => {
    reports(null);
    await prefetchContextLength("silent/model", { backend: "openrouter" });
    await prefetchContextLength("silent/model", { backend: "openrouter" });
    expect(api.modelMetadata).toHaveBeenCalledTimes(1);
  });

  it("asks a custom backend again after a settings change", async () => {
    reports(8_000);
    expect(await prefetchContextLength("edited", { backend: "custom" })).toBe(8_000);
    reports(16_000);
    forgetCustomContextLengths();
    expect(await prefetchContextLength("edited", { backend: "custom" })).toBe(16_000);
  });
});

describe("the size the user chose", () => {
  const M = 1_048_576;
  const choose = (key: string, context_tokens: number) =>
    setModelOptions({ [key]: { context_tokens } });

  it("is used up to what the model can hold, here and hosted", async () => {
    reports(M);
    choose("ollama:muse", M);
    expect(await runContextTokens("muse", "ollama")).toBe(M);
    choose("ollama:muse", 4 * M);
    expect(await runContextTokens("muse", "ollama")).toBe(M);
    expect(await runContextTokens("another", "ollama")).toBe(65_536);
    choose("openrouter:a/large", 524_288);
    expect(await runContextTokens("a/large", "openrouter")).toBe(524_288);
  });

  it("may pass a smaller size set in the model file", async () => {
    api.modelMetadata.mockResolvedValue({ context_length: 8_192, max_context: 262_144 });
    expect(await runContextTokens("filed", "ollama")).toBe(8_192);
    choose("ollama:filed", 131_072);
    expect(await runContextTokens("filed", "ollama")).toBe(131_072);
  });

  it("is the number the meter shows", async () => {
    reports(M);
    for (const [model, backend] of [
      ["shown", "ollama"],
      ["shown:cloud", "ollama"],
      ["org/shown", "mlx"],
      ["a/shown", "openrouter"],
    ] as const) {
      setModelOptions(null);
      const run = await runContextTokens(model, backend);
      expect(windowTokens(model, backend), model).toBe(run);
      choose(`${backend}:${model}`, 262_144);
      expect(await runContextTokens(model, backend)).toBe(262_144);
      expect(windowTokens(model, backend), model).toBe(262_144);
      expect(defaultWindowTokens(model, backend), model).toBe(run);
    }
  });

  it("asks Ollama to let go of a copy that does not fit, and never fails a run", async () => {
    await fitOllamaWindow("muse", 262_144);
    expect(api.ollamaFitWindow).toHaveBeenCalledWith("muse", 262_144, false);
    api.ollamaFitWindow.mockClear();
    await fitOllamaWindow("kimi:cloud", 262_144);
    await fitOllamaWindow("muse", undefined);
    expect(api.ollamaFitWindow).not.toHaveBeenCalled();
    api.ollamaFitWindow.mockRejectedValueOnce("busy");
    await expect(fitOllamaWindow("muse", 1)).resolves.toBeUndefined();
  });

  it("waits longer for a longer conversation", () => {
    expect(firstAnswerMs(0)).toBe(300_000);
    // 512K tokens at 718 a second take 12 minutes.
    expect(firstAnswerMs(524_288 * 4)).toBeGreaterThan(12 * 60_000);
  });
});

describe("the options of a model", () => {
  it("keep one entry per model, none for the defaults", () => {
    const one = withModelOptions(null, "ollama", "muse", { context_tokens: 262_144 });
    const both = withModelOptions(one, "ollama", "muse", { thinking: "low" });
    expect(both).toEqual({ "ollama:muse": { context_tokens: 262_144, thinking: "low" } });
    const other = withModelOptions(both, "mlx", "x", { thinking: "off" });
    expect(withModelOptions(other, "mlx", "x", { thinking: null })).toEqual(both);
  });

  it("send a thinking level only when one was chosen", () => {
    expect(ollamaThink("muse")).toBeUndefined();
    setModelOptions({ "ollama:muse": { thinking: "low" }, "ollama:b": { thinking: "off" } });
    expect(ollamaThink("muse")).toBe("low");
    expect(ollamaThink("b")).toBe(false);
  });
});
