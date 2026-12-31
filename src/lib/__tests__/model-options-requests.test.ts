import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({
  api: {
    ollamaFitWindow: vi.fn(async () => {}),
    ollamaServiceStatus: vi.fn(async () => ({ held: null, cloud_bypass: null })),
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    settingsGet: vi.fn(async () => ({})),
    modelMetadata: vi.fn(async () => ({ context_length: 1_048_576 })),
    mlxEndpoint: vi.fn(async () => ({ base_url: "http://127.0.0.1:1", token: "t" })),
  },
}));
vi.mock("../tauri-api", () => ({ api }));

import { streamAgentChat } from "../agent-loop/agent-chat";
import type { AgentRunOptions } from "../agent-loop/types";
import { streamChat, streamMlxAgentChat } from "../mlx-client";
import { setModelOptions } from "../model-options";
import { streamOllamaPlain } from "../ollama-plain-client";
import type { ServerStatus } from "../../types";

let bodies: Record<string, unknown>[] = [];
beforeEach(() => {
  bodies = [];
  api.ollamaFitWindow.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('{"message":{"content":"hi"},"done":true}\n', { status: 200 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setModelOptions(null);
});

const said = [{ conversation_id: 1, role: "user" as const, content: "hello" }];
const chat = async () => {
  for await (const c of streamOllamaPlain("127.0.0.1", 11434, "muse", said, { numCtx: 262_144 })) {
    if (c.done) break;
  }
};
const agent = () =>
  streamAgentChat(
    { model: "muse", backend: "ollama", contextTokens: 262_144 } as AgentRunOptions,
    said,
    [],
    new AbortController().signal,
    () => {},
    () => {},
  );

describe.each([
  ["chat", chat],
  ["agent", agent],
])("a request of the %s", (_name, send) => {
  it("carries the size, after a copy with a smaller one was let go", async () => {
    await send();
    expect(api.ollamaFitWindow).toHaveBeenCalledWith("muse", 262_144, false);
    expect(bodies[0]).toMatchObject({ options: { num_ctx: 262_144 } });
    expect(bodies[0]).not.toHaveProperty("think");
  });

  it("carries the thinking level the user chose", async () => {
    setModelOptions({ "ollama:muse": { thinking: "low" } });
    await send();
    setModelOptions({ "ollama:muse": { thinking: "off" } });
    await send();
    expect(bodies.map((b) => b.think)).toEqual(["low", false]);
  });
});

describe("a request to MLX", () => {
  const status = {
    running: true,
    backend: "mlx",
    model: "org/m",
    host: "127.0.0.1",
    port: 1,
  } as ServerStatus;
  const send = async () => {
    for await (const c of streamChat(status, said)) if (c.done) break;
    await streamMlxAgentChat(
      status,
      said,
      [],
      new AbortController().signal,
      () => {},
    );
  };

  it("carries the thinking level the user chose, in chat and agent", async () => {
    await send();
    setModelOptions({ "mlx:org/m": { thinking: "low" } });
    await send();
    setModelOptions({ "mlx:org/m": { thinking: "off" } });
    await send();
    const low = { enable_thinking: true, reasoning_effort: "low" };
    const off = { enable_thinking: false };
    expect(bodies.map((b) => b.chat_template_kwargs)).toEqual([
      undefined,
      undefined,
      low,
      low,
      off,
      off,
    ]);
  });
});
