import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerStatus } from "../../types";

const mlxEndpoint = vi.hoisted(() =>
  vi.fn(async (_model: string) => ({
    base_url: "http://127.0.0.1:50123",
    token: "launch-secret",
  })),
);
vi.mock("../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    mlxEndpoint,
    // The daemon reports the test model as running on this Mac.
    modelMetadata: async () => ({
      context_length: null,
      vision: null,
      remote: false,
      source: "ollama",
    }),
  },
}));

import { streamChat } from "../mlx-client";

/**
 * Build a Response whose body is a ReadableStream emitting the given chunks
 * as separate Uint8Arrays — so the SSE line buffer must reassemble lines
 * that split across reads.
 */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const STATUS: ServerStatus = {
  running: true,
  ready: true,
  model: "test-model",
  backend: "mlx",
  host: "localhost",
  port: 1234,
};

function dataLine(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`;
}

async function drain(gen: AsyncGenerator<{ delta: string; done: boolean }>) {
  const deltas: string[] = [];
  let sawDone = false;
  for await (const c of gen) {
    if (c.delta) deltas.push(c.delta);
    if (c.done) sawDone = true;
  }
  return { deltas, sawDone };
}

describe("streamChat — SSE line buffering", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("parses one delta per data: line and stops at [DONE]", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([dataLine("Hello, "), dataLine("world"), "data: [DONE]\n"]),
      ),
    );
    const { deltas, sawDone } = await drain(streamChat(STATUS, []));
    expect(deltas.join("")).toBe("Hello, world");
    expect(sawDone).toBe(true);
  });

  it("reassembles a data: line split across two read chunks", async () => {
    const full = dataLine("split-token");
    const mid = Math.floor(full.length / 2);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([full.slice(0, mid), full.slice(mid), "data: [DONE]\n"]),
      ),
    );
    const { deltas } = await drain(streamChat(STATUS, []));
    expect(deltas.join("")).toBe("split-token");
  });

  it("ignores blank lines, comments and malformed JSON keepalives", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          "\n",
          ": keepalive comment\n",
          "data: {not json}\n",
          dataLine("real"),
          "data: [DONE]\n",
        ]),
      ),
    );
    const { deltas } = await drain(streamChat(STATUS, []));
    expect(deltas.join("")).toBe("real");
  });

  it("handles [DONE] arriving in the same chunk as a content line", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse([dataLine("end") + "data: [DONE]\n"])),
    );
    const { deltas, sawDone } = await drain(streamChat(STATUS, []));
    expect(deltas.join("")).toBe("end");
    expect(sawDone).toBe(true);
  });

  it("terminates cleanly when the stream ends without an explicit [DONE]", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse([dataLine("partial")])),
    );
    const { deltas, sawDone } = await drain(streamChat(STATUS, []));
    expect(deltas.join("")).toBe("partial");
    expect(sawDone).toBe(true);
  });
});

describe("streamChat — reaching the app's MLX server", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    mlxEndpoint.mockClear();
  });

  it("asks Rust for the running server and sends its secret", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      sseResponse(["data: [DONE]\n"]),
    );
    vi.stubGlobal("fetch", fetchMock);
    await drain(streamChat(STATUS, []));
    expect(mlxEndpoint).toHaveBeenCalledWith("test-model");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:50123/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer launch-secret",
    );
  });

  it("leaves Ollama's OpenAI endpoint as it was", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      sseResponse(["data: [DONE]\n"]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const ollama = { ...STATUS, backend: "ollama", port: 11434 };
    await drain(streamChat(ollama, []));
    expect(mlxEndpoint).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:11434/v1/chat/completions");
    expect(init.headers).not.toHaveProperty("Authorization");
  });

  it("surfaces why the server cannot be reached, without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mlxEndpoint.mockRejectedValueOnce("No model is running");
    await expect(drain(streamChat(STATUS, []))).rejects.toThrow(
      "No model is running",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops waiting for a loading server when the user aborts", async () => {
    mlxEndpoint.mockReturnValueOnce(new Promise(() => {}));
    const ctrl = new AbortController();
    const pending = drain(streamChat(STATUS, [], { signal: ctrl.signal }));
    ctrl.abort();
    await expect(pending).rejects.toBeDefined();
  });
});
