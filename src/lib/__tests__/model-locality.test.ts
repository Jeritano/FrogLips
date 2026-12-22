import { describe, expect, it, beforeEach, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  classifyHostReach,
  classifyInferenceHost,
  customBackendBaseUrl,
  isCloudModel,
  isLoopbackHostname,
  isOllamaCloudModel,
  isOllamaCloudTag,
  mayRunOnThisMac,
  modelLocation,
  modelPlacePhrase,
  modelPlaceTag,
  registerCustomBackendHosts,
  registerRemoteOllamaModels,
  __resetOllamaLocalityForTests,
  cloudProviderLabel,
  normalizeOllamaName,
} from "../model-locality";
import { KNOWN_CLOUD_TAGS } from "../cloud-tags";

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

describe("model locality", () => {
  beforeEach(() => {
    registerCustomBackendHosts([]);
    __resetOllamaLocalityForTests();
  });

  it("treats every shipped Ollama cloud tag as cloud", () => {
    for (const tag of Object.values(KNOWN_CLOUD_TAGS)) {
      expect(isOllamaCloudTag(tag), tag).toBe(true);
      expect(isCloudModel("ollama", tag), tag).toBe(true);
    }
  });

  it("keeps ordinary local models local once the daemon says so", () => {
    registerRemoteOllamaModels([
      { id: "llama3.1:8b", remote: false },
      { id: "qwen3-coder:30b", remote: false },
    ]);
    expect(isCloudModel("ollama", "llama3.1:8b")).toBe(false);
    expect(isCloudModel("ollama", "qwen3-coder:30b")).toBe(false);
    expect(isCloudModel("mlx", "mlx-community/Qwen3-8B")).toBe(false);
    expect(isCloudModel("native", "x.gguf")).toBe(false);
    expect(cloudProviderLabel("ollama", "llama3.1:8b")).toBe("this Mac");
  });

  it("counts an Ollama model nobody has reported on as cloud for privacy", () => {
    expect(modelLocation("ollama", "gpt")).toBe("unknown");
    expect(isCloudModel("ollama", "gpt")).toBe(true);
    // Request tuning still treats it as a local model.
    expect(isOllamaCloudModel("gpt")).toBe(false);
    expect(cloudProviderLabel("ollama", "gpt")).toContain("not confirmed");
  });

  it("describes each location truthfully: an unplaced model is unconfirmed, not cloud", () => {
    registerRemoteOllamaModels([
      { id: "llama3.1:8b", remote: false },
      { id: "big:latest", remote: true },
    ]);
    registerCustomBackendHosts([
      { id: "lan", base_url: "http://192.168.1.20:8000/v1", name: "Box" },
      { id: "api", base_url: "https://api.example.com/v1", name: "Hosted" },
    ]);
    expect(modelPlacePhrase("ollama", "llama3.1:8b")).toBe("runs on this Mac");
    expect(modelPlacePhrase("mlx", "mlx-community/x")).toBe("runs on this Mac");
    expect(modelPlacePhrase("ollama", "big")).toBe("runs in the cloud on ollama.com");
    expect(modelPlacePhrase("openrouter", "a/b")).toBe("runs in the cloud on OpenRouter");
    expect(modelPlacePhrase("custom", "api")).toContain("in the cloud on Hosted (api.example.com)");
    expect(modelPlacePhrase("custom", "lan")).toContain("another machine");
    const unplaced = modelPlacePhrase("ollama", "renamed-copy:latest");
    expect(unplaced).toBe("is not confirmed to run on this Mac (Ollama)");
    expect(unplaced).not.toContain("cloud");
    expect(modelPlaceTag("ollama", "llama3.1:8b")).toBe("");
    expect(modelPlaceTag("ollama", "big")).toBe("cloud");
    expect(modelPlaceTag("custom", "lan")).toBe("network");
    expect(modelPlaceTag("ollama", "renamed-copy:latest")).toBe("unconfirmed");
    // Privacy still treats the unplaced model as leaving this Mac.
    expect(isCloudModel("ollama", "renamed-copy:latest")).toBe(true);
  });

  it("a listing that cannot tell keeps what is known", () => {
    registerRemoteOllamaModels([{ id: "gpt:latest", remote: true }]);
    // Daemon down: an empty list, or CLI entries without a remote flag.
    registerRemoteOllamaModels([]);
    registerRemoteOllamaModels([{ id: "gpt:latest" }]);
    expect(isCloudModel("ollama", "gpt:latest")).toBe(true);
    expect(isOllamaCloudModel("gpt:latest")).toBe(true);
  });

  it("matches the names Ollama treats as one model", () => {
    registerRemoteOllamaModels([{ id: "gpt:latest", remote: true }]);
    for (const n of ["gpt", "GPT", "library/gpt", "registry.ollama.ai/library/gpt:latest"]) {
      expect(isCloudModel("ollama", n), n).toBe(true);
    }
    expect(normalizeOllamaName("me/coder")).toBe("me/coder:latest");
    expect(normalizeOllamaName("host:5000/me/coder")).toBe("host:5000/me/coder:latest");
  });

  it("answers are shared through storage, so a new window starts with them", async () => {
    registerRemoteOllamaModels([{ id: "coder", remote: true }]);
    vi.resetModules();
    const fresh = await import("../model-locality");
    expect(fresh.isCloudModel("ollama", "coder")).toBe(true);
    expect(fresh.isOllamaCloudModel("coder:latest")).toBe(true);
  });

  it("asks the app where a model runs and records the answer", async () => {
    const meta = vi.fn(async (model: string) => ({
      context_length: null,
      vision: null,
      remote: model === "gpt",
      source: "ollama",
    }));
    vi.doMock("../tauri-api", () => ({ api: { modelMetadata: meta } }));
    vi.resetModules();
    const loc = await import("../model-locality");
    const { resolveModelLocality } = await import("../model-locality-resolve");
    loc.__resetOllamaLocalityForTests();
    await resolveModelLocality("ollama", "gpt");
    await resolveModelLocality("ollama", "llama3:8b");
    await resolveModelLocality("mlx", "org/model");
    expect(loc.isCloudModel("ollama", "gpt")).toBe(true);
    expect(loc.isCloudModel("ollama", "llama3:8b")).toBe(false);
    expect(meta).toHaveBeenCalledTimes(2);
    vi.doUnmock("../tauri-api");
  });

  it("an earlier 'runs here' answer does not stand in when the app cannot tell", async () => {
    const answers = new Map<string, boolean | null | "fail">([
      ["gpt", null],
      ["coder", "fail"],
      ["kimi", null],
      ["llama3:8b", false],
    ]);
    const meta = vi.fn(async (model: string) => {
      const a = answers.get(model);
      if (a === "fail") throw new Error("no answer");
      return { context_length: null, vision: null, remote: a ?? null, source: "" };
    });
    vi.doMock("../tauri-api", () => ({ api: { modelMetadata: meta } }));
    vi.resetModules();
    const loc = await import("../model-locality");
    const { resolveModelLocality } = await import("../model-locality-resolve");
    loc.__resetOllamaLocalityForTests();
    // Earlier answers: the names may since have been given to other models.
    loc.registerRemoteOllamaModels([
      { id: "gpt", remote: false },
      { id: "coder", remote: false },
      { id: "kimi", remote: true },
      { id: "llama3:8b", remote: false },
    ]);
    for (const m of ["gpt", "coder", "kimi", "llama3:8b"]) {
      await resolveModelLocality("ollama", m);
    }
    expect(loc.isCloudModel("ollama", "gpt")).toBe(true);
    expect(loc.isCloudModel("ollama", "coder")).toBe(true);
    // A remote answer is kept, and a fresh local answer still counts.
    expect(loc.isOllamaCloudModel("kimi")).toBe(true);
    expect(loc.isCloudModel("ollama", "llama3:8b")).toBe(false);
    vi.doUnmock("../tauri-api");
  });

  it("a window with an older copy never writes another window's newer answer away", async () => {
    registerRemoteOllamaModels([{ id: "alias", remote: false }]);
    vi.resetModules();
    const other = await import("../model-locality");
    expect(other.isCloudModel("ollama", "alias")).toBe(false);
    // This window then learns the name now points at a cloud model; the other
    // window has not heard yet and records answers of its own.
    registerRemoteOllamaModels([{ id: "alias", remote: true }]);
    other.registerRemoteOllamaModels([{ id: "coder", remote: false }]);
    other.forgetOllamaLocal("alias");
    expect(other.isOllamaCloudModel("alias")).toBe(true);
    vi.resetModules();
    const later = await import("../model-locality");
    expect(later.isOllamaCloudModel("alias")).toBe(true);
    expect(later.isCloudModel("ollama", "coder")).toBe(false);
  });

  it("a fresh answer from any window still replaces an older one", async () => {
    registerRemoteOllamaModels([{ id: "alias", remote: true }]);
    vi.resetModules();
    const other = await import("../model-locality");
    expect(other.isOllamaCloudModel("alias")).toBe(true);
    other.recordOllamaLocality("alias", false);
    expect(other.isCloudModel("ollama", "alias")).toBe(false);
    vi.resetModules();
    const later = await import("../model-locality");
    expect(later.isCloudModel("ollama", "alias")).toBe(false);
  });

  it("a fresh answer is asked again once the record no longer matches it", async () => {
    const meta = vi.fn(async () => ({
      context_length: null,
      vision: null,
      remote: true,
      source: "ollama",
    }));
    vi.doMock("../tauri-api", () => ({ api: { modelMetadata: meta } }));
    vi.resetModules();
    const loc = await import("../model-locality");
    const { resolveModelLocality } = await import("../model-locality-resolve");
    loc.__resetOllamaLocalityForTests();
    await resolveModelLocality("ollama", "alias");
    await resolveModelLocality("ollama", "alias");
    expect(meta).toHaveBeenCalledTimes(1);
    // Another window wrote an older answer back: it is not trusted as fresh.
    loc.registerRemoteOllamaModels([{ id: "alias", remote: false }]);
    await resolveModelLocality("ollama", "alias");
    expect(meta).toHaveBeenCalledTimes(2);
    expect(loc.isOllamaCloudModel("alias")).toBe(true);
    vi.doUnmock("../tauri-api");
  });

  it("guards that keep content here treat an unplaced model as possibly local", () => {
    registerRemoteOllamaModels([
      { id: "here:8b", remote: false },
      { id: "renamed", remote: true },
    ]);
    registerCustomBackendHosts([
      { id: "lan", base_url: "http://192.168.1.20:8000/v1" },
      { id: "loop", base_url: "http://127.0.0.1:1234/v1" },
    ]);
    expect(mayRunOnThisMac("ollama", "not-listed:7b")).toBe(true);
    expect(mayRunOnThisMac(undefined, "not-listed:7b")).toBe(true);
    expect(mayRunOnThisMac("ollama", "here:8b")).toBe(true);
    expect(mayRunOnThisMac("mlx", "org/model")).toBe(true);
    expect(mayRunOnThisMac("custom", "loop")).toBe(true);
    expect(mayRunOnThisMac("custom", "missing")).toBe(true);
    expect(mayRunOnThisMac("ollama", "renamed")).toBe(false);
    expect(mayRunOnThisMac("ollama", "kimi-k2:cloud")).toBe(false);
    expect(mayRunOnThisMac("openrouter", "any")).toBe(false);
    expect(mayRunOnThisMac("custom", "lan")).toBe(false);
  });

  it("uses the daemon's remote flag for renamed cloud copies", () => {
    registerRemoteOllamaModels([{ id: "my-alias:latest", remote: false }]);
    expect(isOllamaCloudModel("my-alias:latest")).toBe(false);
    registerRemoteOllamaModels([{ id: "my-alias:latest", remote: true }]);
    expect(isCloudModel("ollama", "my-alias:latest")).toBe(true);
  });

  it("decides custom backends by host", () => {
    registerCustomBackendHosts([
      { id: "a", base_url: "http://localhost:1234/v1" },
      { id: "b", base_url: "https://api.example.com/v1" },
    ]);
    expect(modelLocation("custom", "a")).toBe("local");
    expect(modelLocation("custom", "b")).toBe("remote");
    // Unknown host: never assumed local for privacy decisions.
    expect(modelLocation("custom", "missing")).toBe("unknown");
    expect(isCloudModel("custom", "missing")).toBe(true);
    expect(isCloudModel("openrouter", "anything")).toBe(true);
  });

  it("treats a custom backend on another machine in the network as off this Mac", () => {
    registerCustomBackendHosts([
      { id: "lan", base_url: "http://192.168.1.20:8000/v1" },
      { id: "tailnet", base_url: "http://100.101.1.2:8000/v1" },
      { id: "mdns", base_url: "http://gpu-box.local:8000/v1" },
      { id: "loop", base_url: "http://127.0.0.1:1234/v1" },
      { id: "loop6", base_url: "http://[::1]:1234/v1" },
    ]);
    for (const id of ["lan", "tailnet", "mdns"]) {
      expect(modelLocation("custom", id), id).toBe("network");
      expect(isCloudModel("custom", id), id).toBe(true);
      // The inference gate still treats them as local hardware.
      expect(classifyInferenceHost(customBackendBaseUrl(id)), id).toBe("local");
    }
    expect(isCloudModel("custom", "loop")).toBe(false);
    expect(isCloudModel("custom", "loop6")).toBe(false);
    expect(classifyHostReach("http://10.1.2.3")).toBe("network");
    expect(classifyHostReach("http://localhost:11434")).toBe("mac");
  });

  it("does not take a public name ending in a private IP for a local host", () => {
    expect(classifyInferenceHost("http://10.0.0.1.example.com/v1")).toBe("remote");
    expect(classifyInferenceHost("http://10.0.0.1:8000")).toBe("local");
    expect(classifyInferenceHost("http://fd.example.com")).toBe("remote");
    expect(classifyInferenceHost("http://[fd00::1]:80")).toBe("local");
  });
});

describe("no raw cloud-tag checks outside the shared helper", () => {
  function walk(dir: string, out: string[]) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name === "__tests__" || name === "node_modules") continue;
        walk(p, out);
      } else if (/\.(ts|tsx)$/.test(name)) {
        out.push(p);
      }
    }
  }
  it("every ':cloud' / '-cloud' suffix test goes through model-locality", () => {
    const files: string[] = [];
    walk(join(__dirname, "..", ".."), files);
    const offenders = files.filter((f) => {
      if (f.endsWith("model-locality.ts")) return false;
      const src = readFileSync(f, "utf8");
      return /(endsWith|includes)\(\s*["'](:cloud|-cloud)["']\s*\)/.test(src);
    });
    expect(offenders).toEqual([]);
  });
});

describe("isLoopbackHostname", () => {
  const host = (u: string) => new URL(u).hostname;

  it("accepts localhost names and loopback addresses in every written form", () => {
    for (const u of [
      "http://localhost:1234",
      "http://LOCALHOST.:1234",
      "http://box.localhost:8080",
      "http://127.0.0.1:8080",
      "http://127.1:8080",
      "http://0x7f.1:8080",
      "http://127.200.0.9",
      "http://[::1]:1337",
      "http://[::ffff:127.0.0.1]:1234",
    ]) {
      expect(isLoopbackHostname(host(u)), u).toBe(true);
    }
  });

  it("refuses every other host, including this Mac's unspecified address", () => {
    for (const u of [
      "http://0.0.0.0:8080",
      "http://[::]:8080",
      "http://192.168.1.5:8000",
      "http://[::ffff:192.168.1.5]:8000",
      "http://localhost.example.com",
      "http://notlocalhost",
      "https://api.example.com",
    ]) {
      expect(isLoopbackHostname(host(u)), u).toBe(false);
    }
  });
});
