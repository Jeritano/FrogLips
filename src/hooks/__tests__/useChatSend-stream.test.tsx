import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatImage, Conversation, Message, ServerStatus } from "../../types";

/* Stop, stall, busy state and routing targets on the plain-chat path. */

const { addMessage, state, calls } = vi.hoisted(() => ({
  addMessage: vi.fn(async (..._a: unknown[]) => 1),
  state: {
    /** What the native client does after its first chunk. */
    native: (async () => {}) as () => Promise<void>,
    recall: (async () => []) as () => Promise<never[]>,
    decision: null as Record<string, unknown> | null,
  },
  calls: [] as { kind: string; host?: string; port?: number }[],
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    addMessage: (...a: unknown[]) => addMessage(...a),
    settingsGet: vi.fn(async () => ({})),
    modelMetadata: vi.fn(async () => ({ context_length: null, remote: false })),
  },
}));
vi.mock("../../lib/native-client", () => ({
  // Like the real one, a stopped stream ends normally.
  streamNativeChat: async function* () {
    calls.push({ kind: "native" });
    await state.native();
    yield { delta: "", done: true };
  },
}));
vi.mock("../../lib/ollama-plain-client", () => ({
  streamOllamaPlain: async function* (host: string, port: number) {
    calls.push({ kind: "ollama", host, port });
    yield { delta: "ok", done: false };
    yield { delta: "", done: true };
  },
}));
vi.mock("../../lib/memory-client", () => ({
  getMemoryMode: () => "manual",
  recall: () => state.recall(),
  formatRecallBlock: () => null,
  extractFacts: vi.fn(async () => []),
  saveMemory: vi.fn(),
  getRagContextEnabled: () => false,
  retrieveRagContext: vi.fn(async () => []),
  formatRagContextBlock: () => null,
}));
vi.mock("../../lib/chat-router", async (orig) => ({
  ...(await orig<typeof import("../../lib/chat-router")>()),
  loadRoutes: () => (state.decision ? [{ id: "r1" }] : []),
  routeChatMessage: vi.fn(async () => state.decision),
}));

import { useChatSend, type ChatSend, type ChatSendConfig } from "../useChatSend";
import type { AgentSettings } from "../useAgentSettings";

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

const NATIVE = {
  running: true,
  model: "local-gguf",
  backend: "native",
  host: "",
  port: 0,
} as ServerStatus;
const CONV: Conversation = { id: 7, title: "t", model: null, created_at: 1 };

let chat: ChatSend;
let root: Root;
async function mount(over: Partial<ChatSendConfig> = {}) {
  const config: ChatSendConfig = {
    status: NATIVE,
    agentMode: false,
    agentAvailable: false,
    workspaceRoot: null,
    convParams: { temperature: null, top_p: null, max_tokens: null, system_prompt: null },
    agent: {} as AgentSettings,
    messages: [],
    ensureConversation: async () => CONV,
    convRef: { current: CONV },
    requestConfirmation: async () => ({ approve: false, remember: false }),
    setMessages: vi.fn(),
    setStreaming: vi.fn(),
    setErr: vi.fn(),
    setRecalled: vi.fn(),
    setAgentStatus: vi.fn(),
    setAgentMetrics: vi.fn(),
    ...over,
  };
  function Probe() {
    chat = useChatSend(config);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return config;
}

/** The last reply appended to the message list. */
function lastAppended(config: ChatSendConfig): Message | undefined {
  const updates = vi.mocked(config.setMessages).mock.calls
    .map(([u]) => u)
    .filter((u) => typeof u === "function");
  const last = updates[updates.length - 1] as ((m: Message[]) => Message[]) | undefined;
  return last?.([])[0];
}

beforeEach(() => {
  addMessage.mockClear();
  calls.length = 0;
  state.native = async () => {};
  state.recall = async () => [];
  state.decision = null;
});
afterEach(() => act(() => root.unmount()));

describe("plain chat", () => {
  it("leaves a reply running when another chat tries to send", async () => {
    let finish = () => {};
    state.native = () => new Promise<void>((r) => (finish = r));
    const convRef = { current: CONV as Conversation | null };
    const config = await mount({ convRef });
    let first!: Promise<boolean | void>;
    await act(async () => {
      first = chat.send("hi");
      await new Promise((r) => setTimeout(r, 20));
    });
    convRef.current = { ...CONV, id: 8 };
    expect(chat.liveReply(7)).toBe("");
    expect(chat.liveReply(8)).toBeUndefined();
    await act(async () => {
      expect(await chat.send("from another chat")).toBe(false);
    });
    expect(config.setErr).toHaveBeenCalledWith(
      expect.stringContaining("Another chat is still being answered"),
    );
    expect(calls).toHaveLength(1);
    await act(async () => {
      finish();
      await first;
    });
    expect(chat.canSend()).toBe(true);
    expect(chat.liveReply(7)).toBeUndefined();
  });

  it("marks a reply stopped when the client just ends the stream", async () => {
    state.native = async () => chat.abort();
    const config = await mount();
    await act(async () => chat.send("hi"));
    expect(lastAppended(config)?.content).toBe("[stopped before response]");
    expect(config.setErr).not.toHaveBeenCalledWith(expect.stringContaining("empty reply"));
  });

  it("reports a stalled stream instead of calling it a Stop", async () => {
    state.native = async () => {
      throw new DOMException("Fetch is aborted", "AbortError");
    };
    const config = await mount();
    await act(async () => chat.send("hi"));
    expect(config.setErr).toHaveBeenCalledWith(expect.stringContaining("stalled"));
    expect(lastAppended(config)).toBeUndefined(); // no "[stopped]" row
  });

  it("is busy during recall, and a Stop there sends nothing to the model", async () => {
    let release = () => {};
    state.recall = () => new Promise((r) => (release = () => r([])));
    const config = await mount();
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = chat.send("hi");
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(config.setStreaming).toHaveBeenLastCalledWith("");
    await act(async () => {
      chat.abort();
      release();
      await sending;
    });
    expect(calls).toEqual([]);
    expect(config.setStreaming).toHaveBeenLastCalledWith(undefined);
  });

  it("sends a routed Ollama model to the Ollama service, not the active server", async () => {
    state.decision = {
      routeId: "r1",
      label: "Small",
      model: "llama3:8b",
      backend: "ollama",
      preset: null,
      method: "keyword",
    };
    await mount({ routingEnabled: true });
    await act(async () => chat.send("hi"));
    expect(calls).toEqual([{ kind: "ollama", host: "127.0.0.1", port: 11434 }]);
  });

  it("resends a message with its images", async () => {
    const images: ChatImage[] = [{ mime: "image/png", base64: "AA==", size_bytes: 1 }];
    await mount();
    await act(async () => chat.resend("look", [], {}, images));
    expect(addMessage.mock.calls[0].slice(0, 5)).toEqual([7, "user", "look", null, images]);
  });

  it("tells the composer to keep a message that was never saved", async () => {
    await mount({ status: { ...NATIVE, running: false } });
    await act(async () => expect(await chat.send("kept")).toBe(false));
  });
});
