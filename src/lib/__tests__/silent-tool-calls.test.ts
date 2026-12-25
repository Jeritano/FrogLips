import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerStatus } from "../../types";

/*
 * Ollama and the MLX server send nothing while a model writes a tool call, so a
 * long file is minutes of silence. That must not count as a stalled stream, and
 * a call lost to the length limit must be reported as cut off.
 */
vi.mock("../tauri-api", () => ({
  api: {
    mlxEndpoint: vi.fn(async () => ({ base_url: "http://127.0.0.1:50123", token: "t" })),
    ollamaServiceStatus: vi.fn(async () => ({ held: null, cloud_bypass: null })),
  },
}));

import { streamOllamaChat } from "../agent-loop/ollama-client";
import { streamMlxAgentChat } from "../mlx-client";

const TOOLS = [{ type: "function", function: { name: "write_file" } }];
const MINUTE = 60_000;

/** Sends `first`, stays silent for `silenceMs`, then sends `rest`. */
function pausingFetch(first: string, silenceMs: number, rest: string) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(first));
        const t = setTimeout(() => {
          c.enqueue(enc.encode(rest));
          c.close();
        }, silenceMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          c.error(init.signal!.reason);
        });
      },
    });
    return new Response(body, { status: 200 });
  });
}

const line = (o: object) => `${JSON.stringify(o)}\n`;
const ollama = (body: object) =>
  streamOllamaChat("http://localhost/api/chat", body, new AbortController().signal, () => {});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a long silence from Ollama", () => {
  const first = line({ message: { content: "Writing it now." } });
  const rest = line({
    message: { tool_calls: [{ function: { name: "write_file", arguments: { path: "a" } } }] },
    done: true,
    done_reason: "stop",
  });

  it("is waited out when tools are offered", async () => {
    vi.stubGlobal("fetch", pausingFetch(first, 10 * MINUTE, rest));
    const p = ollama({ model: "m", tools: TOOLS });
    await vi.advanceTimersByTimeAsync(10 * MINUTE + 10);
    const r = await p;
    expect(r.tool_calls).toHaveLength(1);
    expect(r.truncated).toBe(false);
  });

  it("still counts as a stall without tools", async () => {
    vi.stubGlobal("fetch", pausingFetch(first, 10 * MINUTE, rest));
    const p = ollama({ model: "m" });
    const failed = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await failed;
  });

  it("does not wait forever with tools", async () => {
    vi.stubGlobal("fetch", pausingFetch(first, 60 * MINUTE, rest));
    const p = ollama({ model: "m", tools: TOOLS });
    const failed = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    await failed;
  });
});

describe("a reply cut off at the length limit", () => {
  it("is reported by the Ollama client", async () => {
    vi.stubGlobal(
      "fetch",
      pausingFetch("", 1, line({ message: { content: "" }, done: true, done_reason: "length" })),
    );
    const p = ollama({ model: "m", tools: TOOLS });
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toMatchObject({ content: "", tool_calls: [], truncated: true });
  });

  it("is reported by the MLX client, which also waits out silence", async () => {
    const sse = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
    vi.stubGlobal(
      "fetch",
      pausingFetch(
        sse({ choices: [{ delta: { content: "ok" } }] }),
        10 * MINUTE,
        sse({ choices: [{ delta: {}, finish_reason: "length" }] }) + "data: [DONE]\n\n",
      ),
    );
    const status = { running: true, ready: true, model: "m", backend: "mlx", host: "localhost", port: 1 } as ServerStatus;
    const p = streamMlxAgentChat(status, [], TOOLS, new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(10 * MINUTE + 10);
    expect(await p).toMatchObject({ content: "ok", truncated: true });
  });
});
