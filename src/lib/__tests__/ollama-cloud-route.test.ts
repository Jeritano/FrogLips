import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const status = vi.hoisted(() => ({
  fn: vi.fn(),
  // The native check of the program on Ollama's port.
  listener: vi.fn(),
  // What the daemon reports about where each model runs; absent = cannot tell.
  remote: new Map<string, boolean>([["llama3.2:3b", false]]),
}));

vi.mock("../tauri-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../tauri-api")>();
  return {
    ...real,
    api: {
      ...real.api,
      ollamaServiceStatus: status.fn,
      ollamaListenerCheck: status.listener,
      modelMetadata: async (model: string) => ({
        context_length: null,
        vision: null,
        remote: status.remote.get(model) ?? null,
        source: "ollama",
      }),
    },
  };
});

import {
  OllamaCloudRouteRefused,
  OllamaListenerRefused,
  admitOllamaCloudChat,
  forgetOllamaCloudApprovals,
  setOllamaCloudAsker,
  type OllamaCloudAsker,
} from "../inference-gate";
import { streamChat } from "../mlx-client";
import { streamAgentChat } from "../agent-loop/agent-chat";
import type { AgentRunOptions } from "../agent-loop/types";

const NOT_OURS =
  "a proxy is set, but the Ollama service running now was not started by Froglips";

function svc(over: Record<string, unknown> = {}) {
  return {
    listening: true,
    started_by_froglips: false,
    alive: false,
    is_ollama: false,
    proxy_matches: false,
    current: false,
    proxy_set: true,
    held: null,
    proxy_id: "tor",
    cloud_bypass: NOT_OURS,
    ...over,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let unregister: (() => void) | null = null;
function answerWith(fn: OllamaCloudAsker) {
  unregister?.();
  const asker = vi.fn(fn);
  unregister = setOllamaCloudAsker(asker);
  return asker;
}

beforeEach(() => {
  status.fn.mockReset();
  status.fn.mockResolvedValue(svc());
  status.listener.mockReset();
  status.listener.mockResolvedValue(undefined);
});
afterEach(() => {
  unregister?.();
  unregister = null;
  forgetOllamaCloudApprovals();
  vi.unstubAllGlobals();
});

describe("the program on Ollama's port", () => {
  const SANDBOXED =
    "Not sent to Ollama: the program listening on 127.0.0.1:11434 runs inside a macOS sandbox";

  it("is checked before every Ollama chat, and a passing check lets a local model go", async () => {
    await expect(admitOllamaCloudChat("llama3.2:3b")).resolves.toBeUndefined();
    await expect(admitOllamaCloudChat(null)).resolves.toBeUndefined();
    expect(status.listener).toHaveBeenCalledTimes(2);
  });

  it("refuses any chat, local model or not, with the native reason", async () => {
    status.listener.mockRejectedValue(SANDBOXED);
    for (const model of ["llama3.2:3b", "kimi-k2:cloud", null]) {
      const err = await admitOllamaCloudChat(model).catch((e) => e);
      expect(err, String(model)).toBeInstanceOf(OllamaListenerRefused);
      expect(err.message).toBe(SANDBOXED);
    }
    expect(status.fn).not.toHaveBeenCalled();
  });

  it("refuses when nothing listens, and says so", async () => {
    const QUIET =
      "Not sent to Ollama: nothing is listening on 127.0.0.1:11434. Start Ollama, then try again";
    status.listener.mockRejectedValue({ notListening: true, message: QUIET });
    const err = await admitOllamaCloudChat("llama3.2:3b").catch((e) => e);
    expect(err).toBeInstanceOf(OllamaListenerRefused);
    expect(err.message).toBe(QUIET);
    expect(err.notListening).toBe(true);
    status.listener.mockRejectedValue({ notListening: false, message: SANDBOXED });
    const caged = await admitOllamaCloudChat("llama3.2:3b").catch((e) => e);
    expect(caged.message).toBe(SANDBOXED);
    expect(caged.notListening).toBe(false);
  });

  it("refuses when the check cannot run", async () => {
    status.listener.mockRejectedValue(new Error("ipc down"));
    await expect(admitOllamaCloudChat("llama3.2:3b")).rejects.toThrow(
      OllamaListenerRefused,
    );
  });

  it("stops plain chat and agent runs before anything is sent", async () => {
    status.listener.mockRejectedValue(SANDBOXED);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const stream = streamChat(
      {
        running: true,
        ready: true,
        model: "llama3.2:3b",
        backend: "ollama",
        host: "127.0.0.1",
        port: 11434,
      },
      [{ conversation_id: 1, role: "user", content: "hi" }],
    );
    await expect(stream.next()).rejects.toThrow(SANDBOXED);
    await expect(
      streamAgentChat(
        { model: "llama3.2:3b", backend: "ollama" } as AgentRunOptions,
        [{ conversation_id: 1, role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        () => {},
        () => {},
      ),
    ).rejects.toThrow(SANDBOXED);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Ollama Cloud chats while a proxy is set", () => {
  it("never checks a local model", async () => {
    await admitOllamaCloudChat("llama3.2:3b");
    expect(status.fn).not.toHaveBeenCalled();
  });

  it("checks a renamed cloud copy, and a model whose location is unknown", async () => {
    status.remote.set("gpt", true);
    for (const model of ["gpt", "not-reported:7b"]) {
      const err = await admitOllamaCloudChat(model).catch((e) => e);
      expect(err, model).toBeInstanceOf(OllamaCloudRouteRefused);
    }
    expect(status.fn).toHaveBeenCalledTimes(2);
  });

  it("goes ahead when the service is Froglips' own on the proxy, or no proxy is set", async () => {
    status.fn.mockResolvedValue(svc({ current: true, cloud_bypass: null }));
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).resolves.toBeUndefined();
    status.fn.mockResolvedValue(svc({ proxy_set: false, cloud_bypass: null }));
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).resolves.toBeUndefined();
  });

  it("refuses with the reason when nobody can be asked", async () => {
    const asker = answerWith(async () => true);
    const err = await admitOllamaCloudChat("kimi-k2:cloud").catch((e) => e);
    expect(err).toBeInstanceOf(OllamaCloudRouteRefused);
    expect(err.message).toBe(
      `Not sent: "kimi-k2:cloud" runs on Ollama Cloud, and ${NOT_OURS}`,
    );
    expect(asker).not.toHaveBeenCalled();
    // A window with no dialog cannot ask either.
    unregister?.();
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow(NOT_OURS);
  });

  it("refuses while outbound is held, without asking", async () => {
    status.fn.mockResolvedValue(
      svc({ held: "settings could not be read", cloud_bypass: "nothing may leave" }),
    );
    const asker = answerWith(async () => true);
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow("nothing may leave");
    expect(asker).not.toHaveBeenCalled();
  });

  it("refuses when the service status cannot be read", async () => {
    status.fn.mockRejectedValue(new Error("ipc down"));
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).rejects.toThrow(
      /could not check whether the Ollama service uses the proxy/,
    );
  });

  it("asks once per session and proxy setting, and the answer covers later runs", async () => {
    const asker = answerWith(async () => true);
    await Promise.all([
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
      admitOllamaCloudChat("glm-4.6:cloud", { askPerson: true }),
    ]);
    expect(asker).toHaveBeenCalledTimes(1);
    expect(asker.mock.calls[0][0]).toEqual({
      model: "kimi-k2:cloud",
      reason: NOT_OURS,
    });
    // Agreed for this proxy: a run nobody watches goes ahead too.
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).resolves.toBeUndefined();
    expect(asker).toHaveBeenCalledTimes(1);
    // Another proxy setting needs its own answer.
    status.fn.mockResolvedValue(svc({ proxy_id: "corp" }));
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).rejects.toThrow();
    await admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true });
    expect(asker).toHaveBeenCalledTimes(2);
  });

  it("checks the setting in effect after the answer", async () => {
    // The proxy setting changed while the question was open: asked again.
    const asker = answerWith(async () => {
      status.fn.mockResolvedValue(svc({ proxy_id: "corp" }));
      return true;
    });
    await admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true });
    expect(asker).toHaveBeenCalledTimes(2);
    // A hold began while the question was open: refused despite the yes.
    forgetOllamaCloudApprovals();
    status.fn.mockResolvedValue(svc());
    answerWith(async () => {
      status.fn.mockResolvedValue(
        svc({ held: "settings could not be read", cloud_bypass: "nothing may leave" }),
      );
      return true;
    });
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow("nothing may leave");
  });

  it("a no is not remembered as a yes", async () => {
    const asker = answerWith(async () => false);
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow(NOT_OURS);
    await expect(
      admitOllamaCloudChat("kimi-k2:cloud", { askPerson: true }),
    ).rejects.toThrow(NOT_OURS);
    expect(asker).toHaveBeenCalledTimes(2);
  });

  it("a stopped request withdraws the question", async () => {
    let withdrawn: AbortSignal | null = null;
    answerWith(
      (_q, signal) =>
        new Promise<boolean>((resolve) => {
          withdrawn = signal;
          signal.addEventListener("abort", () => resolve(true));
        }),
    );
    const ctrl = new AbortController();
    const p = admitOllamaCloudChat("kimi-k2:cloud", {
      askPerson: true,
      signal: ctrl.signal,
    });
    await tick();
    ctrl.abort();
    await expect(p).rejects.toThrow(NOT_OURS);
    expect(withdrawn!.aborted).toBe(true);
    // The withdrawn question's late "yes" does not count.
    await expect(admitOllamaCloudChat("kimi-k2:cloud")).rejects.toThrow();
  });
});

describe("every Ollama chat path checks first", () => {
  it("plain chat refuses before anything is sent", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const stream = streamChat(
      {
        running: true,
        ready: true,
        model: "kimi-k2:cloud",
        backend: "ollama",
        host: "127.0.0.1",
        port: 11434,
      },
      [{ conversation_id: 1, role: "user", content: "hi" }],
    );
    await expect(stream.next()).rejects.toThrow(NOT_OURS);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an agent run asks only when a person can answer", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const asker = answerWith(async () => false);
    const run = (egressPolicy?: AgentRunOptions["egressPolicy"]) =>
      streamAgentChat(
        { model: "kimi-k2:cloud", backend: "ollama", egressPolicy } as AgentRunOptions,
        [{ conversation_id: 1, role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        () => {},
        () => {},
      );
    // Flow cards and remote runs: refused, nobody asked.
    await expect(run({ mode: "deny" })).rejects.toThrow(NOT_OURS);
    await expect(run({ mode: "allow" })).rejects.toThrow(NOT_OURS);
    expect(asker).not.toHaveBeenCalled();
    // Interactive run: asked (and refused here).
    await expect(run()).rejects.toThrow(NOT_OURS);
    expect(asker).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("each file that sends to the Ollama service calls the check", () => {
    const root = join(__dirname, "..", "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (name === "__tests__" || name === "node_modules") continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) files.push(p);
      }
    };
    walk(root);
    const sends = /\/(api\/(chat|generate|embed|embeddings)|v1\/chat\/completions)`/;
    const senders = files.filter((f) => {
      const text = readFileSync(f, "utf8");
      return sends.test(text) && /fetch\(/.test(text);
    });
    const ollamaClient = join(root, "lib", "agent-loop", "ollama-client.ts");
    // streamOllamaChat is only reached through streamAgentChat, which checks.
    const unchecked = senders.filter(
      (f) => f !== ollamaClient && !readFileSync(f, "utf8").includes("admitOllamaCloudChat("),
    );
    expect(senders.length).toBeGreaterThan(4);
    expect(unchecked).toEqual([]);
    const ollamaClientCallers = files.filter(
      (f) => f !== ollamaClient && readFileSync(f, "utf8").includes("streamOllamaChat("),
    );
    expect(ollamaClientCallers.map((f) => f.slice(root.length))).toEqual([
      "/lib/agent-loop/agent-chat.ts",
    ]);
  });
});
