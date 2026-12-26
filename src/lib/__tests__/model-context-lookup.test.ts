import { beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({
  api: { modelMetadata: vi.fn(), settingsGet: vi.fn() },
}));
vi.mock("../tauri-api", () => ({ api }));

import {
  forgetCustomContextLengths,
  prefetchContextLength,
  resolveContextTokens,
  runContextTokens,
} from "../model-context-lookup";

const reports = (n: number | null) =>
  api.modelMetadata.mockResolvedValue({
    context_length: n,
    vision: null,
    source: "",
  });

beforeEach(() => {
  vi.clearAllMocks();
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
    expect(resolveContextTokens("big:cloud", { backend: "ollama" })).toBe(
      200_000,
    );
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
