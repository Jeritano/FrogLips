import { describe, expect, it, beforeEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  classifyHostReach,
  classifyInferenceHost,
  customBackendBaseUrl,
  isCloudModel,
  isOllamaCloudModel,
  isOllamaCloudTag,
  modelLocation,
  registerCustomBackendHosts,
  registerRemoteOllamaModels,
} from "../model-locality";
import { KNOWN_CLOUD_TAGS } from "../cloud-tags";

describe("model locality", () => {
  beforeEach(() => {
    registerCustomBackendHosts([]);
    registerRemoteOllamaModels([]);
  });

  it("treats every shipped Ollama cloud tag as cloud", () => {
    for (const tag of Object.values(KNOWN_CLOUD_TAGS)) {
      expect(isOllamaCloudTag(tag), tag).toBe(true);
      expect(isCloudModel("ollama", tag), tag).toBe(true);
    }
  });

  it("keeps ordinary local models local", () => {
    expect(isCloudModel("ollama", "llama3.1:8b")).toBe(false);
    expect(isCloudModel("ollama", "qwen3-coder:30b")).toBe(false);
    expect(isCloudModel("mlx", "mlx-community/Qwen3-8B")).toBe(false);
    expect(isCloudModel("native", "x.gguf")).toBe(false);
  });

  it("uses the daemon's remote flag for renamed cloud copies", () => {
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
