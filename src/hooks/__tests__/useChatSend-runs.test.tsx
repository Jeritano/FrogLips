import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Conversation, Message, ServerStatus } from "../../types";
import type { ReplyUsage } from "../../lib/mlx-client";
import type { AgentRunOptions } from "../../lib/agent-loop";

/* A send from start to finish: a chat left while it is answered, a reply that
 * is replaced, stopped or cut, a resumed run, and what is saved of each. */

const h = vi.hoisted(() => ({
  addMessage: vi.fn(async (..._a: unknown[]) => 0),
  settings: {} as Record<string, unknown>,
  perf: vi.fn(async (_row: unknown) => undefined),
  checkpoint: vi.fn(async (..._a: unknown[]) => undefined),
  close: vi.fn(async (..._a: unknown[]) => undefined),
  cancelShell: vi.fn(),
  setSubagents: vi.fn(),
  /** What the plain-chat model answers. */
  reply: (async function* () {}) as (
    signal: AbortSignal,
  ) => AsyncGenerator<{ delta: string; done: boolean; usage?: unknown }>,
  /** What was sent to it, per request. */
  sent: [] as { model: string; history: Message[] }[],
  run: (async () => null) as (o: AgentRunOptions) => Promise<string | null>,
  runs: [] as AgentRunOptions[],
  decision: null as Record<string, unknown> | null,
  sticky: [] as (string | null)[],
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    addMessage: (...a: unknown[]) => h.addMessage(...a),
    settingsGet: async () => h.settings,
    modelMetadata: async () => ({ context_length: null, remote: false }),
    modelPerfRecord: (row: unknown) => h.perf(row),
    agentRunCheckpoint: (...a: unknown[]) => h.checkpoint(...a),
    agentRunClose: (...a: unknown[]) => h.close(...a),
  },
}));
vi.mock("../../lib/ollama-plain-client", () => ({
  streamOllamaPlain: (
    _host: string,
    _port: number,
    model: string,
    history: Message[],
    o: { signal: AbortSignal },
  ) => {
    h.sent.push({ model, history });
    return h.reply(o.signal);
  },
}));
vi.mock("../../lib/mlx-client", () => ({
  streamChat: (status: ServerStatus, history: Message[], o: { signal: AbortSignal }) => {
    h.sent.push({ model: status.model ?? "", history });
    return h.reply(o.signal);
  },
}));
vi.mock("../../lib/agent-loop", () => ({
  runAgentLoop: (o: AgentRunOptions) => {
    h.runs.push(o);
    return h.run(o);
  },
  cancelActiveShell: h.cancelShell,
  setMaxConcurrentSubagents: h.setSubagents,
}));
vi.mock("../../lib/memory-client", () => ({
  getMemoryMode: () => "off",
  recall: vi.fn(async () => []),
  formatRecallBlock: () => null,
  extractFacts: vi.fn(async () => []),
  saveMemory: vi.fn(),
  getRagContextEnabled: () => false,
  retrieveRagContext: vi.fn(async () => []),
  formatRagContextBlock: () => null,
}));
vi.mock("../../lib/chat-router", async (orig) => ({
  ...(await orig<typeof import("../../lib/chat-router")>()),
  loadRoutes: () => (h.decision ? [{ id: "r1" }] : []),
  routeChatMessage: async (
    _t: string,
    _r: unknown,
    o: { stickyRouteId: string | null },
  ) => {
    h.sticky.push(o.stickyRouteId);
    return h.decision;
  },
}));

import { useChatSend, type ChatSend, type ChatSendConfig } from "../useChatSend";
import type { AgentSettings } from "../useAgentSettings";
import { inferenceGate } from "../../lib/inference-gate";
import { getReplyStat } from "../../lib/reply-stats";
import { BUILTIN_PRESETS } from "../../lib/agent-presets";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  },
});

const LOCAL = {
  running: true,
  model: "llama3:8b",
  backend: "ollama",
  host: "127.0.0.1",
  port: 11434,
} as ServerStatus;
const CONV: Conversation = { id: 7, title: "Seven", model: null, created_at: 1 };
const OTHER: Conversation = { ...CONV, id: 8, title: "Eight" };

let chat: ChatSend;
let root: Root;
/** Draw again, with some of the settings changed. */
let redraw: (over?: Partial<ChatSendConfig>) => Promise<void>;
/** What the chat window would show, kept as the setters are called. */
let screen: {
  messages: Message[];
  streaming: (string | undefined)[];
  errors: (string | null)[];
  status: string[];
};
let convRef: { current: Conversation | null };

function agentSettings(over: Partial<AgentSettings> = {}): AgentSettings {
  return {
    allowlist: [],
    dryRun: false,
    approvedShellPrefixes: [],
    setApprovedShellPrefixes: vi.fn(),
    ...over,
  } as unknown as AgentSettings;
}

async function mount(over: Partial<ChatSendConfig> = {}) {
  const config: ChatSendConfig = {
    status: LOCAL,
    agentMode: false,
    agentAvailable: true,
    workspaceRoot: null,
    convParams: { temperature: null, top_p: null, max_tokens: null, system_prompt: null },
    agent: agentSettings(),
    messages: [],
    ensureConversation: async () => convRef.current ?? CONV,
    convRef,
    requestConfirmation: async () => ({ approve: false, remember: false }),
    setMessages: (u) => {
      screen.messages = typeof u === "function" ? u(screen.messages) : u;
    },
    setStreaming: (v) => void screen.streaming.push(v),
    setErr: (v) => void screen.errors.push(v),
    setRecalled: vi.fn(),
    setAgentStatus: (s) => void screen.status.push(s),
    setAgentMetrics: vi.fn(),
    onUnsavedCode: vi.fn(),
    onSteeringUnused: vi.fn(),
    ...over,
  };
  function Probe({ now }: { now: ChatSendConfig }) {
    chat = useChatSend(now);
    return null;
  }
  root = createRoot(document.createElement("div"));
  redraw = (changed) =>
    act(async () => root.render(<Probe now={{ ...config, ...changed }} />));
  await redraw();
  return config;
}

const last = <T,>(xs: T[]): T | undefined => xs[xs.length - 1];
const saved = () => h.addMessage.mock.calls.map((c) => [c[0], c[1], c[2]]);
const shown = () => screen.messages.map((m) => `${m.role}: ${m.content}`);
const wait = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
/** Until the hook has asked the model `n` times. */
const asked = (n = 1) =>
  act(async () => vi.waitFor(() => expect(h.sent.length + h.runs.length).toBe(n)));

/** A step a test finishes by hand; a stop ends it too. */
function gate(signal?: AbortSignal) {
  let open = () => {};
  const done = new Promise<void>((r) => (open = r));
  signal?.addEventListener("abort", () => open());
  return { done, open };
}

beforeEach(() => {
  let id = 100;
  h.addMessage.mockReset();
  h.addMessage.mockImplementation(async () => ++id);
  for (const f of [h.perf, h.checkpoint, h.close, h.cancelShell, h.setSubagents]) f.mockClear();
  h.settings = {};
  h.sent.length = 0;
  h.runs.length = 0;
  h.sticky.length = 0;
  h.decision = null;
  h.reply = async function* () {
    yield { delta: "ok", done: false };
    yield { delta: "", done: true };
  };
  h.run = async () => null;
  store.clear();
  screen = { messages: [], streaming: [], errors: [], status: [] };
  convRef = { current: CONV };
});
afterEach(() => act(() => root.unmount()));

describe("the callbacks", () => {
  it("stay the same from one draw to the next, and use the latest settings", async () => {
    await mount({ status: null });
    const before = { ...chat };
    await redraw({ status: { ...LOCAL, model: "other:7b" } });
    for (const [name, fn] of Object.entries(before))
      expect(chat[name as keyof ChatSend], name).toBe(fn);
    await act(async () => void (await before.send("hi")));
    expect(h.sent.map((s) => s.model)).toEqual(["other:7b"]);
  });
});

describe("a plain reply", () => {
  it("is saved in its own chat, and shown nowhere else, when the user opens another chat", async () => {
    const more = gate();
    h.reply = async function* () {
      yield { delta: "first ", done: false };
      await more.done;
      yield { delta: "second", done: false };
      yield { delta: "", done: true };
    };
    await mount();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await asked();
    await wait(40);
    expect(last(screen.streaming)).toBe("first ");
    expect(chat.liveReply(7)).toBe("first ");

    convRef.current = OTHER;
    screen.messages = [];
    screen.streaming = [];
    await act(async () => {
      more.open();
      await sending;
    });
    expect(saved()).toEqual([
      [7, "user", "hi"],
      [7, "assistant", "first second"],
    ]);
    expect(screen.messages).toEqual([]);
    expect(screen.streaming).toEqual([undefined]);
    expect(chat.liveReply(7)).toBeUndefined();
  });

  it("goes on while another chat is open, and can be read again on the way back", async () => {
    const more = gate();
    const end = gate();
    h.reply = async function* () {
      yield { delta: "first ", done: false };
      await more.done;
      yield { delta: "second", done: false };
      await end.done;
      yield { delta: "", done: true };
    };
    await mount();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await asked();
    convRef.current = OTHER;
    screen.streaming = [];
    more.open();
    await act(async () =>
      vi.waitFor(() => expect(chat.liveReply(7)).toBe("first second")),
    );
    expect(chat.liveReply(8)).toBeUndefined();
    expect(screen.streaming).toEqual([]);
    convRef.current = CONV;
    await act(async () => {
      end.open();
      await sending;
    });
    expect(last(shown())).toBe("assistant: first second");
  });

  it("keeps the words written before Stop: saved as written, shown as stopped", async () => {
    h.reply = async function* (signal) {
      yield { delta: "Half a repl", done: false };
      await gate(signal).done;
      throw new DOMException("aborted", "AbortError");
    };
    await mount();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await asked();
    await act(async () => {
      chat.abort();
      await sending;
    });
    expect(last(saved())).toEqual([7, "assistant", "Half a repl"]);
    expect(last(shown())).toBe("assistant: Half a repl\n\n[stopped]");
    expect(screen.errors).toEqual([null]);
    expect(last(screen.streaming)).toBeUndefined();
  });

  it("replaced by a new send in the same chat leaves that one its Stop and its bubble", async () => {
    let second = gate();
    h.reply = async function* (signal) {
      if (h.sent.length === 1) {
        await gate(signal).done;
        throw new DOMException("aborted", "AbortError");
      }
      second = gate(signal);
      yield { delta: "new", done: false };
      await second.done;
      yield { delta: "", done: true };
    };
    await mount();
    let one!: Promise<unknown>;
    let two!: Promise<unknown>;
    await act(async () => void (one = chat.send("one")));
    await asked();
    await act(async () => void (two = chat.send("two")));
    await asked(2);
    screen.streaming = [];
    await act(async () => void (await one));
    await wait(40);
    expect(screen.streaming).not.toContain(undefined);
    expect(chat.liveReply(7)).toBe("new");
    await act(async () => {
      second.open();
      await two;
    });
    expect(chat.liveReply(7)).toBeUndefined();
    expect(last(saved())).toEqual([7, "assistant", "new"]);
  });

  it("cut off by the next message is saved and shown ahead of it, and the model reads both", async () => {
    let started = () => {};
    const writing = new Promise<void>((r) => (started = r));
    h.reply = async function* (signal) {
      if (h.sent.length === 1) {
        yield { delta: "Half", done: false };
        started();
        await gate(signal).done;
        throw new DOMException("aborted", "AbortError");
      }
      yield { delta: "new", done: false };
      yield { delta: "", done: true };
    };
    // Saving the half answer takes a while.
    let id = 0;
    h.addMessage.mockImplementation(async (_c, role) => {
      if (role === "assistant") await new Promise((r) => setTimeout(r, 20));
      return ++id;
    });
    await mount();
    let one!: Promise<unknown>;
    await act(async () => void (one = chat.send("one")));
    await act(async () => writing);
    await redraw({ messages: screen.messages });
    await act(async () => void (await Promise.all([one, chat.send("two")])));
    expect(saved()).toEqual([
      [7, "user", "one"],
      [7, "assistant", "Half"],
      [7, "user", "two"],
      [7, "assistant", "new"],
    ]);
    expect(shown()).toEqual([
      "user: one",
      "assistant: Half\n\n[stopped]",
      "user: two",
      "assistant: new",
    ]);
    expect(JSON.stringify(h.sent[1])).toMatch(/one.*Half.*two/s);
  });

  it("is cut at the size limit, and says so", async () => {
    const long = "x".repeat(262_145);
    h.reply = async function* () {
      yield { delta: long, done: false };
      yield { delta: "never read", done: false };
    };
    await mount();
    await act(async () => void (await chat.send("hi")));
    expect(last(saved())).toEqual([7, "assistant", long]);
    expect(last(shown())).toBe(
      `assistant: ${long}\n\n[Response truncated at the 256 KB limit — send a follow-up to continue.]`,
    );
  });

  it("that is empty gets a message instead of a row", async () => {
    h.reply = async function* () {
      yield { delta: "", done: true };
    };
    await mount();
    await act(async () => void (await chat.send("hi")));
    expect(last(screen.errors)).toContain("empty reply");
    expect(saved()).toEqual([[7, "user", "hi"]]);
  });

  it("that fails says why, and keeps the message", async () => {
    h.reply = async function* () {
      yield { delta: "", done: false };
      throw new Error("server went away");
    };
    await mount();
    await act(async () => void (await chat.send("hi")));
    expect(last(screen.errors)).toBe(
      "The model stopped responding: Error: server went away. Send again to retry.",
    );
    expect(shown()).toEqual(["user: hi"]);
    expect(last(screen.streaming)).toBeUndefined();
  });

  it("shows and records its speed", async () => {
    h.reply = async function* () {
      yield { delta: "ok", done: false };
      yield {
        delta: "",
        done: true,
        usage: {
          completion_tokens: 50,
          eval_duration_ms: 1000,
          load_duration_ms: 2000,
        } satisfies ReplyUsage,
      };
    };
    await mount();
    await act(async () => void (await chat.send("hi")));
    const stat = getReplyStat(last(screen.messages)?.id);
    expect(stat).toMatchObject({ tokPerSec: 50, coldLoad: true, model: "llama3:8b" });
    expect(h.perf).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "llama3:8b",
        backend: "ollama",
        tok_per_sec: 50,
        completion_tokens: 50,
        cold_load: true,
      }),
    );
  });

  it("offers to save code the user asked a file for", async () => {
    h.reply = async function* () {
      yield { delta: "```js\na();\nb();\nc();\nd();\n```", done: false };
      yield { delta: "", done: true };
    };
    const config = await mount();
    await act(async () => void (await chat.send("write the file game.js")));
    expect(config.onUnsavedCode).toHaveBeenLastCalledWith(
      expect.objectContaining({ filename: "game.js" }),
    );
  });
});

describe("what a plain send carries", () => {
  it("sends pictures of the two latest messages that have any, and keeps the rest on screen", async () => {
    const images = [{ mime: "image/png" as const, base64: "AA==", size_bytes: 1 }];
    const earlier = ["a", "b"].map((content, i) => ({
      id: i + 1,
      conversation_id: 7,
      role: "user" as const,
      content,
      images,
    }));
    await mount({ messages: earlier });
    await act(async () => void (await chat.send("c", images)));
    expect(
      h.sent[0].history
        .filter((m) => m.role === "user")
        .map((m) => [m.content, m.images?.length ?? 0]),
    ).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 1],
    ]);
    expect(screen.messages[0].images).toHaveLength(1);
  });

  it("puts the profile, the chat's own prompt and the route's role ahead of the chat, in that order", async () => {
    h.settings = { user_profile: { enabled: true, name: "Pat Example" } };
    const role = BUILTIN_PRESETS.find((p) => p.id === "coder")!.systemPromptOverride;
    h.decision = {
      routeId: "r1",
      label: "Coder",
      model: "coder:7b",
      backend: "ollama",
      preset: "coder",
      method: "keyword",
    };
    const onRouted = vi.fn();
    await mount({
      routingEnabled: true,
      onRouted,
      convParams: {
        temperature: null,
        top_p: null,
        max_tokens: null,
        system_prompt: "Be brief.",
      },
    });
    await act(async () => void (await chat.send("which model are you?")));
    const { model, history } = h.sent[0];
    expect(model).toBe("coder:7b");
    expect(history.map((m) => m.role)).toEqual(["system", "system", "system", "system", "user"]);
    expect(history[0].content).toContain('"coder:7b"');
    expect(history[1].content).toContain("Pat Example");
    expect(history.slice(2, 4).map((m) => m.content)).toEqual(["Be brief.", role]);
    expect(onRouted).toHaveBeenLastCalledWith(h.decision);
    expect(last(saved())).toEqual([7, "assistant", "ok"]);
    expect(last(screen.messages)?.model).toBe("coder:7b");
    // The next message leans towards the same route.
    await act(async () => void (await chat.send("again")));
    expect(h.sticky).toEqual([null, "r1"]);
  });

  it("gives a chat without any instructions the default one", async () => {
    await mount();
    await act(async () => void (await chat.send("hi")));
    expect(h.sent[0].history.map((m) => `${m.role}: ${m.content}`)).toEqual([
      "system: You are a helpful assistant.",
      "user: hi",
    ]);
  });

  it("sends nothing when stopped while asking about a cloud model", async () => {
    h.decision = {
      routeId: "r1",
      label: "Big",
      model: "gpt-oss:120b-cloud",
      backend: "ollama",
      preset: null,
      method: "keyword",
    };
    await mount({
      routingEnabled: true,
      confirmCloudSend: async () => {
        chat.abort();
        return true;
      },
    });
    await act(async () => void (await chat.send("hi")));
    expect(h.sent).toEqual([]);
    expect(last(screen.streaming)).toBeUndefined();
    expect(chat.canSend()).toBe(true);
    expect(saved()).toEqual([[7, "user", "hi"]]);
  });

  it("goes to the active cloud model when the matched local one is not loaded and the user agrees", async () => {
    h.decision = {
      routeId: "r1",
      label: "Local",
      model: "qwen-local",
      backend: "mlx",
      preset: null,
      method: "keyword",
    };
    const cloud = "gpt-oss:120b-cloud";
    const onRouted = vi.fn();
    const confirmCloudSend = vi.fn(async () => true);
    await mount({
      routingEnabled: true,
      status: { ...LOCAL, model: cloud },
      confirmCloudSend,
      onRouted,
    });
    await act(async () => void (await chat.send("hi")));
    expect(confirmCloudSend).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "local-route-unavailable", model: cloud }),
    );
    expect(h.sent.map((s) => s.model)).toEqual([cloud]);
    expect(onRouted).toHaveBeenLastCalledWith(null);
  });
});

describe("one local reply at a time", () => {
  it("waits for its turn, and gives the turn back", async () => {
    await inferenceGate.acquire();
    await mount();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await wait(20);
    expect(h.sent).toEqual([]);
    await act(async () => {
      inferenceGate.release();
      await sending;
    });
    expect(h.sent).toHaveLength(1);
    expect(inferenceGate.available()).toBe(1);
  });

  it("can be stopped while it waits", async () => {
    await inferenceGate.acquire();
    await mount();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await wait(20);
    await act(async () => {
      chat.abort();
      await sending;
    });
    expect(h.sent).toEqual([]);
    expect(last(shown())).toBe("assistant: [stopped before response]");
    expect(inferenceGate.waiting()).toBe(0);
    inferenceGate.release();
    expect(inferenceGate.available()).toBe(1);
  });
});

describe("an agent run", () => {
  const agent = (over: Partial<ChatSendConfig> = {}) => mount({ agentMode: true, ...over });
  const answer = (o: AgentRunOptions, content: string) =>
    o.onUpdate([...o.messages, { conversation_id: 7, role: "assistant", content, _tmpKey: "t" }]);

  it("shows its text as it is written, then the finished message", async () => {
    h.run = async (o) => {
      o.onAssistantDelta!("Hel");
      await new Promise((r) => setTimeout(r, 40));
      o.onAssistantDelta!("lo");
      await new Promise((r) => setTimeout(r, 40));
      answer(o, "Hello");
      return "Hello";
    };
    await agent();
    await act(async () => void (await chat.send("hi")));
    expect(screen.streaming).toEqual(["Hel", "Hello", undefined, undefined]);
    expect(shown()).toEqual(["user: hi", "assistant: Hello"]);
    expect(last(screen.messages)?.id).toBe(102);
    expect(last(screen.status)).toBe("idle");
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("drops half-written text that the connection has to send again", async () => {
    h.run = async (o) => {
      o.onAssistantDelta!("Hel");
      await new Promise((r) => setTimeout(r, 40));
      o.onStreamReset!();
      o.onAssistantDelta!("Hello");
      await new Promise((r) => setTimeout(r, 40));
      return "Hello";
    };
    await agent();
    await act(async () => void (await chat.send("hi")));
    expect(screen.streaming).toEqual(["Hel", "", "Hello", undefined]);
  });

  it("goes on in its own chat while another one is open", async () => {
    const more = gate();
    h.run = async (o) => {
      await more.done;
      o.onAssistantDelta!("Do");
      answer(o, "Done");
      o.onStatusChange("tool");
      o.onCheckpoint!([]);
      await new Promise((r) => setTimeout(r, 40));
      return "Done";
    };
    await agent();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await asked();
    convRef.current = OTHER;
    screen = { messages: [], streaming: [], errors: [], status: [] };
    await act(async () => {
      more.open();
      await sending;
    });
    expect(h.runs[0].signal.aborted).toBe(false);
    expect(h.checkpoint.mock.calls[0][1]).toBe(7);
    expect(saved()).toEqual([
      [7, "user", "hi"],
      [7, "assistant", "Done"],
    ]);
    expect(screen.messages).toEqual([]);
    expect(screen.errors).toEqual([]);
    // Only the busy state, which both chats share, is reset.
    expect(screen.status).toEqual(["idle"]);
    expect(screen.streaming).toEqual([undefined]);
  });

  it("shows only the words of its current turn when the user comes back to it", async () => {
    const back = gate();
    h.run = async (o) => {
      convRef.current = OTHER;
      o.onAssistantDelta!("Let me look.");
      answer(o, "Let me look.");
      convRef.current = CONV;
      o.onAssistantDelta!("It says");
      await back.done;
      return null;
    };
    await agent();
    let sending!: Promise<unknown>;
    await act(async () => void (sending = chat.send("hi")));
    await asked();
    await wait(40);
    expect(last(screen.streaming)).toBe("It says");
    await act(async () => {
      back.open();
      await sending;
    });
  });

  it("keeps a message it could not use in its own chat when another one is open", async () => {
    h.run = async () => {
      expect(chat.injectSteering("  too late ")).toBe(true);
      convRef.current = OTHER;
      return "done";
    };
    const config = await agent();
    await act(async () => void (await chat.send("go")));
    await wait();
    expect(config.onSteeringUnused).not.toHaveBeenCalled();
    expect(saved()).toContainEqual([7, "user", "too late"]);
  });

  it("takes messages only while it is running", async () => {
    let during: boolean | undefined;
    h.run = async () => {
      during = chat.injectSteering("   ");
      return "done";
    };
    await agent();
    expect(chat.injectSteering("early")).toBe(false);
    await act(async () => void (await chat.send("go")));
    expect(during).toBe(false);
    expect(chat.injectSteering("late")).toBe(false);
  });

  it("says that the model is warming up while it tries once more", async () => {
    h.run = async () => {
      if (h.runs.length === 1) throw new DOMException("aborted", "AbortError");
      expect(last(screen.errors)).toContain("Warming up the model");
      return "done";
    };
    await agent();
    await act(async () => void (await chat.send("go")));
    expect(h.runs).toHaveLength(2);
    expect(last(screen.errors)).toBeNull();
    expect(last(saved())).toEqual([7, "assistant", "done"]);
  });

  it("that fails says why, and stays open to be resumed", async () => {
    h.run = async () => {
      throw new Error("no route to host");
    };
    await agent();
    await act(async () => void (await chat.send("go")));
    expect(last(screen.errors)).toBe(
      "Agent run failed: Error: no route to host. Your message was kept — send again to retry.",
    );
    expect(h.close).not.toHaveBeenCalled();
    expect(last(screen.status)).toBe("idle");
    expect(chat.canSend()).toBe(true);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])("whose reply holds the file it was asked for (written: %s) is judged on that", async (wrote, notes) => {
    const code = "```js\na();\nb();\nc();\nd();\n```";
    h.run = async (o) => {
      o.onMetrics!({ mayHaveWritten: wrote } as Parameters<
        NonNullable<AgentRunOptions["onMetrics"]>
      >[0]);
      o.onReplyCut!();
      return code;
    };
    const config = await agent();
    await act(async () => void (await chat.send("write the file game.js")));
    const offered = vi.mocked(config.onUnsavedCode!).mock.calls.filter(([n]) => n);
    expect(offered).toHaveLength(notes);
    expect(last(screen.errors)).toContain("cut off at the length limit");
  });

  it("gets the settings, the role and the limits the user chose", async () => {
    h.settings = {
      agent_max_iterations: 120,
      max_concurrent_subagents: 3,
      disabled_tools: ["run_shell"],
      computer_use_enabled: true,
      saved_apis: [{ name: "weather" }],
      ollama_keep_alive: "5m",
    };
    const setApprovedShellPrefixes = vi.fn();
    await agent({
      workspaceRoot: "/work",
      agent: agentSettings({
        allowlist: ["web_fetch"],
        activePreset: {
          id: "p",
          name: "P",
          description: "",
          allowedTools: ["read_file"],
          systemPromptOverride: "You read.",
        },
        dryRun: true,
        approveAllWrite: true,
        setApprovedShellPrefixes,
      }),
    });
    await act(async () => void (await chat.send("go")));
    expect(h.setSubagents).toHaveBeenCalledWith(3);
    expect(h.runs[0]).toMatchObject({
      model: "llama3:8b",
      backend: "ollama",
      requestText: "go",
      conversationId: 7,
      origin: { kind: "chat", label: "Seven" },
      workspaceRoot: "/work",
      maxIterations: 120,
      disabledTools: ["run_shell"],
      computerUseEnabled: true,
      savedApiNames: ["weather"],
      keepAlive: "5m",
      systemPromptOverride: "You read.",
      toolAllowlist: ["read_file"],
      approveAllWrite: true,
      dryRun: true,
      injectSkills: true,
      pinnedSkills: true,
    });
    h.runs[0].onApproveShellPrefix!("git status");
    const add = setApprovedShellPrefixes.mock.calls[0][0] as (p: string[]) => string[];
    expect(add(["ls"])).toEqual(["ls", "git status"]);
    expect(add(["git status"])).toEqual(["git status"]);
  });
});

describe("resuming an agent run", () => {
  const history: Message[] = [{ id: 1, conversation_id: 7, role: "user", content: "build it" }];
  const turns = [{ turn_index: 0, role: "assistant", content: "step one" }];
  const resume = () => chat.resumeRun({ prompt: "build it", priorHistory: history, runId: "run:a", turns });
  const started = (over: object = {}) =>
    store.set(
      "froglips.runSettings.v1",
      JSON.stringify([
        [
          "run:a",
          { allowlist: ["read_file"], dryRun: true, presetId: null, presetName: null, workspace: null, ...over },
        ],
      ]),
    );

  it("goes on under the same run, with no new message and no wider limits", async () => {
    started();
    h.run = async (o) => {
      o.onCheckpoint!([]);
      return "finished";
    };
    await mount({ agentMode: true, agent: agentSettings({ allowlist: ["read_file", "run_shell"] }) });
    await act(async () => void (await resume()));
    expect(h.runs[0]).toMatchObject({
      resumeFromTurns: turns,
      toolAllowlist: ["read_file"],
      dryRun: true,
    });
    expect(saved()).toEqual([[7, "assistant", "finished"]]);
    expect(h.checkpoint.mock.calls[0][0]).toBe("run:a");
    expect(h.close).toHaveBeenCalledWith("run:a", 7);
  });

  it("stays open to be resumed again when it is stopped", async () => {
    started();
    h.run = async () => {
      chat.abort();
      return null;
    };
    await mount({ agentMode: true });
    await act(async () => void (await resume()));
    expect(h.close).not.toHaveBeenCalled();
    expect(last(shown())).toBe("assistant: [stopped before response]");
  });

  it("is refused in another workspace, and outside agent mode", async () => {
    started({ workspace: "/elsewhere" });
    await mount({ agentMode: true });
    await act(async () => void (await resume()));
    expect(last(screen.errors)).toContain("/elsewhere");
    expect(last(screen.status)).toBe("idle");
    act(() => root.unmount());
    await mount({ agentMode: false });
    await act(async () => void (await resume()));
    expect(last(screen.errors)).toContain("turn on Agent mode");
    expect(h.runs).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});
