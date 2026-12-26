import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerStatus } from "../../types";

const sent = vi.hoisted(() => ({ cloud: [] as string[], local: [] as string[] }));

vi.mock("../custom-client", () => ({
  streamCustomChat: async function* (_id: string, msgs: { content: string }[]) {
    sent.cloud.push(msgs[0]?.content ?? "");
    yield { delta: "1", done: false };
    yield { delta: "", done: true };
  },
}));
vi.mock("../mlx-client", () => ({
  streamChat: async function* () {
    yield { delta: "", done: true };
  },
}));
vi.mock("../native-client", () => ({
  streamNativeChat: async function* () {
    yield { delta: "", done: true };
  },
}));
// No embedder: the semantic stage is skipped.
const embedder = vi.hoisted(() => ({ name: "nomic-embed-text" }));
vi.mock("../memory-client", () => ({
  embedModelName: () => embedder.name,
  embed: vi.fn(async () => {
    throw new Error("no embedder");
  }),
}));
vi.mock("../inference-gate", () => ({
  admitOllamaCloudChat: vi.fn(async () => undefined),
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

import { routeChatMessage, targetStatus, type ChatRoute } from "../chat-router";
import { embed } from "../memory-client";
import {
  __resetOllamaLocalityForTests,
  registerRemoteOllamaModels,
} from "../model-locality";

const OPENROUTER: ServerStatus = {
  running: true,
  model: "some/remote-model",
  backend: "openrouter",
  host: "127.0.0.1",
  port: 0,
} as ServerStatus;

const route = (model: string): ChatRoute => ({
  id: model,
  label: "Writer",
  whenToUse: "writing help",
  keywords: ["zzz-no-match"],
  model,
  backend: "ollama",
});

beforeEach(() => {
  store.clear();
  sent.cloud.length = 0;
  sent.local.length = 0;
  __resetOllamaLocalityForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      sent.local.push(init.body);
      return { ok: true, json: async () => ({ message: { content: "1" } }) };
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routeChatMessage keeps a message on this Mac when a route may run here", () => {
  it("does not classify on a cloud model when a route's model is not yet placed", async () => {
    // Nothing recorded yet for the route model (e.g. Ollama was down at launch).
    const d = await routeChatMessage("help me write a note", [route("llama3:8b")], {
      status: OPENROUTER,
    });
    expect(sent.cloud).toEqual([]);
    expect(d).toBeNull();
  });

  it("does not classify on a cloud model when a route is known local", async () => {
    registerRemoteOllamaModels([{ id: "llama3:8b", remote: false }]);
    await routeChatMessage("help me write a note", [route("llama3:8b")], {
      status: OPENROUTER,
    });
    expect(sent.cloud).toEqual([]);
  });

  it("still classifies on a cloud model when every route is known to be cloud", async () => {
    registerRemoteOllamaModels([{ id: "team-writer", remote: true }]);
    const d = await routeChatMessage(
      "help me write a note",
      [route("team-writer"), route("kimi-k2:cloud")],
      { status: OPENROUTER },
    );
    expect(sent.cloud).toHaveLength(1);
    expect(d?.method).toBe("classifier");
  });

  it("classifies on a local active model as before", async () => {
    registerRemoteOllamaModels([{ id: "qwen3:8b", remote: false }]);
    const d = await routeChatMessage("help me write a note", [route("llama3:8b")], {
      status: { ...OPENROUTER, backend: "ollama", model: "qwen3:8b" },
    });
    expect(sent.cloud).toEqual([]);
    expect(sent.local).toHaveLength(1);
    expect(d?.routeId).toBe("llama3:8b");
  });
});

describe("semantic route prototypes", () => {
  it("are rebuilt for another embedding model, and a partial one is not kept", async () => {
    const r = { ...route("m"), id: "proto", utterances: ["one", "two"] };
    const asked: string[] = [];
    let failing = "";
    vi.mocked(embed).mockImplementation(async (t: string) => {
      asked.push(t);
      return t === failing ? null : [1, 0];
    });
    const run = async () => {
      asked.length = 0;
      await routeChatMessage("hello", [r], { status: OPENROUTER });
      return asked.filter((t) => t !== "hello");
    };
    failing = "two";
    expect(await run()).toEqual(["one", "two"]);
    failing = "";
    expect(await run()).toEqual(["one", "two"]); // the partial mean was not cached
    expect(await run()).toEqual([]);
    embedder.name = "other-embedder";
    expect(await run()).toEqual(["one", "two"]);
    embedder.name = "nomic-embed-text";
  });
});

describe("targetStatus", () => {
  it("gives an Ollama target its own address only when another backend is active", () => {
    expect(targetStatus(OPENROUTER, "ollama", "a:1b")).toMatchObject({ host: "127.0.0.1", port: 11434 });
    const own = { ...OPENROUTER, backend: "ollama", host: "h", port: 1 };
    expect(targetStatus(own, "ollama", "a:1b")).toMatchObject({ host: "h", port: 1 });
  });
});
