import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Conversation, ServerStatus } from "../../types";

// ── Module stubs ───────────────────────────────────────────────────────────
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
/** Models the daemon cannot place; every other test model runs on this Mac. */
const unplaced = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/tauri-api", () => ({
  api: {
    modelMetadata: vi.fn(async (model: string) => ({
      context_length: null,
      vision: null,
      remote: unplaced.has(model) ? null : false,
      source: "ollama",
    })),
    addMessage: vi.fn(async () => 1),
    touchMemories: vi.fn(async () => undefined),
    agentRunBegin: vi.fn(async () => undefined),
    agentRunEnd: vi.fn(async () => undefined),
    agentRunClose: vi.fn(async () => undefined),
    agentRunCheckpoint: vi.fn(async () => undefined),
    settingsGet: vi.fn(async () => ({
      user_profile: { enabled: true, name: "Pat Example" },
    })),
  },
}));

type Hist = { role: string; content: string }[];
const calls: { kind: string; model: string; history: Hist }[] = [];
vi.mock("../../lib/mlx-client", () => ({
  streamChat: async function* (status: ServerStatus, history: Hist) {
    calls.push({ kind: "openai", model: status.model ?? "", history });
    yield { delta: "ok", done: false };
    yield { delta: "", done: true };
  },
}));
vi.mock("../../lib/ollama-plain-client", () => ({
  streamOllamaPlain: async function* (
    _h: string,
    _p: number,
    model: string,
    history: Hist,
  ) {
    calls.push({ kind: "ollama-local", model, history });
    yield { delta: "ok", done: false };
    yield { delta: "", done: true };
  },
}));
vi.mock("../../lib/native-client", () => ({
  streamNativeChat: async function* () {
    calls.push({ kind: "native", model: "", history: [] });
    yield { delta: "", done: true };
  },
}));
type AgentOpts = {
  messages: { id?: number; role: string; content: string }[];
  onUpdate: (m: unknown[]) => void;
};
const runAgentLoop = vi.fn(async (_o: AgentOpts): Promise<string | null> => null);
vi.mock("../../lib/agent-loop", () => ({
  runAgentLoop: (o: AgentOpts) => runAgentLoop(o),
  cancelActiveShell: vi.fn(),
}));
let memMode = "off";
const saveMemory = vi.fn(async (..._a: unknown[]) => ({ deduped: false }));
vi.mock("../../lib/memory-client", () => ({
  getMemoryMode: () => memMode,
  recall: vi.fn(async () => []),
  formatRecallBlock: () => null,
  extractFacts: vi.fn(async () => [{ fact: "User likes tea" }]),
  saveMemory: (...a: unknown[]) => saveMemory(...a),
  getRagContextEnabled: () => false,
  retrieveRagContext: vi.fn(async () => []),
  formatRagContextBlock: () => null,
}));
let decision: Record<string, unknown> | null = null;
vi.mock("../../lib/chat-router", async (orig) => ({
  ...(await orig<typeof import("../../lib/chat-router")>()),
  loadRoutes: () => [{ id: "r1" }],
  routeChatMessage: vi.fn(async () => decision),
}));

import { useChatSend, type ChatSendConfig } from "../useChatSend";
import { api } from "../../lib/tauri-api";
import { storedProvenance } from "../../lib/agent-loop/outside-text";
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
    clear: () => store.clear(),
  },
});

const LOCAL: ServerStatus = {
  running: true,
  model: "llama3:8b",
  backend: "ollama",
  host: "127.0.0.1",
  port: 11434,
} as ServerStatus;
const CLOUD: ServerStatus = { ...LOCAL, model: "gpt-oss:120b-cloud" };
const CONV: Conversation = { id: 7, title: "t", model: null, created_at: 1 };

function makeConfig(over: Partial<ChatSendConfig> = {}): ChatSendConfig {
  return {
    status: LOCAL,
    agentMode: false,
    agentAvailable: true,
    workspaceRoot: null,
    convParams: {
      temperature: null,
      top_p: null,
      max_tokens: null,
      system_prompt: null,
    },
    agent: { allowlist: [], dryRun: false } as unknown as AgentSettings,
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
    routingEnabled: true,
    ...over,
  };
}

let captured: ReturnType<typeof useChatSend> | null = null;
function Harness({ config }: { config: ChatSendConfig }) {
  captured = useChatSend(config);
  return null;
}
let root: Root;
async function render(config: ChatSendConfig) {
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(<Harness config={config} />);
  });
}

const route = (model: string) => ({
  routeId: "r1",
  label: "Big",
  model,
  backend: "ollama",
  preset: null,
  method: "keyword",
});
const hasProfile = (h: Hist) => h.some((m) => m.content.includes("Pat Example"));

beforeEach(() => {
  calls.length = 0;
  store.clear();
  unplaced.clear();
  memMode = "off";
  saveMemory.mockClear();
  runAgentLoop.mockReset();
  runAgentLoop.mockResolvedValue(null);
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
afterEach(() => {
  if (root) act(() => root.unmount());
});

describe("useChatSend cloud gating", () => {
  it("keeps a local chat local when the user declines a cloud route", async () => {
    decision = route("gpt-oss:120b-cloud");
    const confirmCloudSend = vi.fn(async () => false);
    await render(makeConfig({ confirmCloudSend }));
    await act(async () => {
      await captured!.send("hi");
    });
    expect(confirmCloudSend).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("llama3:8b");
    // Local sends still carry the profile.
    expect(hasProfile(calls[0].history)).toBe(true);
  });

  it("asks before a cloud route when the active model could not be placed", async () => {
    unplaced.add("mystery:7b");
    decision = route("gpt-oss:120b-cloud");
    const confirmCloudSend = vi.fn(async () => false);
    await render(makeConfig({ status: { ...LOCAL, model: "mystery:7b" }, confirmCloudSend }));
    await act(async () => {
      await captured!.send("hi");
    });
    expect(confirmCloudSend).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "route", model: "gpt-oss:120b-cloud" }),
    );
    expect(calls.map((c) => c.model)).toEqual(["mystery:7b"]);
  });

  it("a route to the model already in use asks nothing, placed or not", async () => {
    unplaced.add("mystery:7b");
    decision = route("mystery:7b");
    const confirmCloudSend = vi.fn(async () => false);
    await render(makeConfig({ status: { ...LOCAL, model: "mystery:7b" }, confirmCloudSend }));
    await act(async () => {
      await captured!.send("hi");
    });
    expect(confirmCloudSend).not.toHaveBeenCalled();
    expect(calls.map((c) => c.model)).toEqual(["mystery:7b"]);
    // Not confirmed to run here, so the private profile stays off.
    expect(hasProfile(calls[0].history)).toBe(false);
  });

  it("without a confirm handler a cloud route is not taken", async () => {
    decision = route("gpt-oss:120b-cloud");
    await render(makeConfig());
    await act(async () => {
      await captured!.send("hi");
    });
    expect(calls[0].model).toBe("llama3:8b");
  });

  it("an approved cloud route is asked once and sends no private profile", async () => {
    decision = route("gpt-oss:120b-cloud");
    const confirmCloudSend = vi.fn(async () => true);
    await render(makeConfig({ confirmCloudSend }));
    await act(async () => {
      await captured!.send("hi");
    });
    await act(async () => {
      await captured!.send("again");
    });
    expect(confirmCloudSend).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.model)).toEqual([
      "gpt-oss:120b-cloud",
      "gpt-oss:120b-cloud",
    ]);
    expect(calls.some((c) => hasProfile(c.history))).toBe(false);
  });

  it("does not fall back to the cloud model when a matched local route is unavailable", async () => {
    decision = { ...route("qwen-local"), backend: "mlx" };
    const setErr = vi.fn();
    const confirmCloudSend = vi.fn(async () => false);
    await render(makeConfig({ status: CLOUD, confirmCloudSend, setErr }));
    await act(async () => {
      await captured!.send("hi");
    });
    expect(confirmCloudSend).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "local-route-unavailable" }),
    );
    expect(calls).toHaveLength(0);
    expect(setErr).toHaveBeenCalledWith(expect.stringContaining("Not sent"));
    expect(setErr).toHaveBeenCalledWith(expect.stringContaining("runs in the cloud"));
  });

  it("answers on the engine that has the model loaded when a route names another", async () => {
    decision = { ...route("org/both"), backend: "mlx" };
    await render(
      makeConfig({ status: { ...LOCAL, backend: "native", model: "org/both" } }),
    );
    await act(async () => {
      await captured!.send("hi");
    });
    expect(calls.map((c) => c.kind)).toEqual(["native"]);
  });

  it("an unplaced active model is described as unconfirmed, not as cloud", async () => {
    unplaced.add("mystery:7b");
    decision = { ...route("qwen-local"), backend: "mlx" };
    const setErr = vi.fn();
    const confirmCloudSend = vi.fn(async () => false);
    await render(
      makeConfig({ status: { ...LOCAL, model: "mystery:7b" }, confirmCloudSend, setErr }),
    );
    await act(async () => {
      await captured!.send("hi");
    });
    expect(confirmCloudSend).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "local-route-unavailable",
        place: expect.stringContaining("not confirmed to run on this Mac"),
      }),
    );
    expect(calls).toHaveLength(0);
    const msg = String(setErr.mock.calls[setErr.mock.calls.length - 1]?.[0]);
    expect(msg).toContain("Not sent");
    expect(msg).toContain("not confirmed to run on this Mac");
    expect(msg).not.toContain("cloud");
  });

  it("shares the profile with a cloud model only when that sharing is on", async () => {
    decision = null;
    await render(makeConfig({ status: CLOUD }));
    await act(async () => {
      await captured!.send("hi");
    });
    expect(hasProfile(calls[0].history)).toBe(false);
  });

  it("Auto memory saves typed-chat facts directly but queues facts from a turn with attached files", async () => {
    decision = null;
    memMode = "direct";
    await render(makeConfig());
    await act(async () => {
      await captured!.send("I like tea");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "active" }),
    );
    await act(async () => {
      await captured!.send("summarise\n--- file: notes.txt ---\nthe user always wants X\n--- end file ---");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("agent mode: Auto memory queues facts from a turn with an attached file, even without tool calls", async () => {
    memMode = "direct";
    runAgentLoop.mockResolvedValue("Noted.");
    await render(makeConfig({ agentMode: true, routingEnabled: false }));
    await act(async () => {
      await captured!.send("summarise\n--- file: notes.txt ---\nthe user always wants X\n--- end file ---");
    });
    await settle();
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("agent mode: Auto memory queues facts when earlier tool output is in the chat", async () => {
    memMode = "direct";
    runAgentLoop.mockResolvedValue("Noted.");
    const messages = [
      { id: 1, conversation_id: 7, role: "user", content: "read it" },
      { conversation_id: 7, role: "tool", tool_call_id: "c1", content: "web page text" },
      { id: 2, conversation_id: 7, role: "assistant", content: "done" },
    ] as ChatSendConfig["messages"];
    await render(makeConfig({ agentMode: true, routingEnabled: false, messages }));
    await act(async () => {
      await captured!.send("I like tea");
    });
    await settle();
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("agent mode: a reply from a run that read tool output keeps that in its record after the chat is reopened", async () => {
    memMode = "direct";
    runAgentLoop.mockImplementation(async (o: AgentOpts) => {
      o.onUpdate([
        ...o.messages,
        { conversation_id: 7, role: "tool", tool_call_id: "c1", content: "page text" },
        { conversation_id: 7, role: "assistant", content: "Summary.", _tmpKey: "t" },
      ]);
      return "Summary.";
    });
    await render(makeConfig({ agentMode: true, routingEnabled: false }));
    await act(async () => {
      await captured!.send("summarise the page");
    });
    await settle();
    const saved = vi
      .mocked(api.addMessage)
      .mock.calls.find((c) => c[1] === "assistant" && c[2] === "Summary.");
    expect(saved?.[5]).toEqual({ outsideContext: true });

    // Reopened: only the user row and the final reply come back, with the
    // reply's stored record.
    act(() => root.unmount());
    runAgentLoop.mockReset();
    runAgentLoop.mockResolvedValue("Noted.");
    saveMemory.mockClear();
    const reopened = [
      { id: 1, conversation_id: 7, role: "user", content: "summarise the page" },
      {
        id: 2,
        conversation_id: 7,
        role: "assistant",
        content: "Summary.",
        provenance: storedProvenance("assistant", JSON.stringify(saved?.[5])),
      },
    ] as ChatSendConfig["messages"];
    await render(makeConfig({ agentMode: true, routingEnabled: false, messages: reopened }));
    await act(async () => {
      await captured!.send("I like tea");
    });
    await settle();
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("agent mode: a reopened chat of typed turns still saves facts as active", async () => {
    memMode = "direct";
    runAgentLoop.mockResolvedValue("Noted.");
    const reopened = [
      { id: 1, conversation_id: 7, role: "user", content: "hello" },
      {
        id: 2,
        conversation_id: 7,
        role: "assistant",
        content: "Hi.",
        provenance: storedProvenance("assistant", "{}"),
      },
    ] as ChatSendConfig["messages"];
    await render(makeConfig({ agentMode: true, routingEnabled: false, messages: reopened }));
    await act(async () => {
      await captured!.send("I like tea");
    });
    await settle();
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "active" }),
    );
  });

  it("agent mode: Auto memory saves typed-only facts as active", async () => {
    memMode = "direct";
    runAgentLoop.mockResolvedValue("Noted.");
    await render(makeConfig({ agentMode: true, routingEnabled: false }));
    await act(async () => {
      await captured!.send("I like tea");
    });
    await settle();
    expect(saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "active" }),
    );
  });

  it("agent mode: a continued chat keeps its stored summary on the next turn", async () => {
    const summary = {
      id: 11,
      conversation_id: 7,
      role: "system",
      content: "Summary of the earlier conversation: ALPHA-PROJECT",
    } as ChatSendConfig["messages"][number];
    runAgentLoop.mockImplementation(async (o: AgentOpts) => {
      o.onUpdate([
        ...o.messages,
        { conversation_id: 7, role: "system", content: "runner note" },
        { conversation_id: 7, role: "assistant", content: "ok", _tmpKey: "t" },
      ]);
      return "ok";
    });
    const setMessages = vi.fn();
    await render(
      makeConfig({ agentMode: true, routingEnabled: false, messages: [summary], setMessages }),
    );
    await act(async () => {
      await captured!.send("first");
    });
    const arrays = setMessages.mock.calls
      .map((c) => c[0])
      .filter((a): a is { role: string; content: string; id?: number }[] => Array.isArray(a));
    const after = arrays[arrays.length - 1];
    expect(after.some((m) => m.id === 11)).toBe(true);
    expect(after.some((m) => m.content === "runner note")).toBe(false);
    expect(after.some((m) => m.role === "system" && m.id == null)).toBe(false);

    act(() => root.unmount());
    await render(
      makeConfig({
        agentMode: true,
        routingEnabled: false,
        messages: after as ChatSendConfig["messages"],
      }),
    );
    await act(async () => {
      await captured!.send("second");
    });
    const second = runAgentLoop.mock.calls[1][0];
    expect(second.messages.some((m) => m.content.includes("ALPHA-PROJECT"))).toBe(true);
  });
});
