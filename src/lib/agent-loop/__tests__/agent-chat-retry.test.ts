import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";
import { streamAgentChat } from "../agent-chat";
import { RETRY_MAX } from "../ollama-client";
import type { AgentRunOptions } from "../types";
import { streamCustomAgentChat } from "../../custom-client";

// The custom / OpenRouter agent path is routed through Rust, not `fetch`, so the
// retry tests above (which stub `fetch`) never exercise it. Mock the client so
// we can feed the EXACT Rust-formatted 5xx string and assert the retry fires.
// No proxy set: Ollama Cloud chats go ahead (see inference-gate.ts).
const listener = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
vi.mock("../../tauri-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../tauri-api")>();
  return {
    ...real,
    api: {
      ...real.api,
      // The program on Ollama's port passes the native check.
      ollamaListenerCheck: listener,
      ollamaServiceStatus: vi.fn(async () => ({ held: null, cloud_bypass: null })),
      mlxEndpoint: vi.fn(async () => ({ base_url: "http://127.0.0.1:9", token: "t" })),
    },
  };
});

vi.mock("../../custom-client", () => ({
  streamCustomAgentChat: vi.fn(),
}));
const customMock = vi.mocked(streamCustomAgentChat);

const OLLAMA_STATUS = {
  running: true,
  ready: true,
  model: "llama3:8b",
  backend: "ollama",
  host: "127.0.0.1",
  port: 11434,
};

/** NDJSON Response carrying a single Ollama final-message line. */
function ndjsonResponse(text: string): Response {
  const body = JSON.stringify({ message: { content: text } }) + "\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

/** Minimal AgentRunOptions for a streamAgentChat call. */
function baseOpts(): AgentRunOptions {
  return {
    model: "test-model",
    messages: [],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: () => {},
    onStatusChange: () => {},
    requestConfirmation: async () => ({ approve: true }),
    signal: new AbortController().signal,
  };
}

const MSGS: Message[] = [{ conversation_id: 1, role: "user", content: "hi" }];

describe("streamAgentChat — retry / backoff predicate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listener.mockReset();
    listener.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Advance fake timers concurrently with the in-flight promise so backoff
   *  `setTimeout`s resolve. The promise is created before timers advance so a
   *  synchronous rejection is never left unhandled. */
  function runWithTimers<T>(p: Promise<T>): Promise<T> {
    const settled = p.then(
      (v) => ({ ok: true as const, v }),
      (e) => ({ ok: false as const, e }),
    );
    return vi
      .runAllTimersAsync()
      .then(() => settled.then((r) => (r.ok ? r.v : Promise.reject(r.e))));
  }

  it("retries a 5xx error and succeeds on a later attempt", async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call++;
      if (call === 1) {
        return new Response("upstream exploded", { status: 503 });
      }
      return ndjsonResponse("recovered");
    });
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    const result = await runWithTimers(
      streamAgentChat(
        baseOpts(),
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {
          retries++;
        },
      ),
    );

    expect(result.content).toBe("recovered");
    expect(retries).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a bare connection TypeError (no HTTP status)", async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call++;
      if (call === 1) throw new TypeError("Failed to fetch");
      return ndjsonResponse("connected");
    });
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    const result = await runWithTimers(
      streamAgentChat(
        baseOpts(),
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {
          retries++;
        },
      ),
    );

    expect(result.content).toBe("connected");
    expect(retries).toBe(1);
  });

  it("checks who listens on Ollama's port before every attempt, retries included", async () => {
    const SANDBOXED =
      "Not sent to Ollama: the program listening on 127.0.0.1:11434 runs inside a macOS sandbox";
    // The first check passes; the port then changes hands.
    let checks = 0;
    listener.mockImplementation(async () => {
      checks++;
      if (checks > 2) throw { notListening: false, message: SANDBOXED };
    });
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const err = await runWithTimers(
      streamAgentChat(
        baseOpts(),
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {},
      ),
    ).catch((e) => e);

    expect(err.message).toBe(SANDBOXED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a run stopped while the port is checked", async () => {
    const stop = new AbortController();
    let checks = 0;
    listener.mockImplementation(async () => {
      checks++;
      // The check right before the request: the run is stopped meanwhile.
      if (checks === 2) stop.abort();
    });
    const fetchMock = vi.fn(async () => ndjsonResponse("late"));
    vi.stubGlobal("fetch", fetchMock);

    const err = await runWithTimers(
      streamAgentChat(baseOpts(), MSGS, [], stop.signal, () => {}, () => {}),
    ).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/aborted/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries while nothing listens on Ollama's port, checking it each time", async () => {
    const QUIET = "Not sent to Ollama: nothing is listening on 127.0.0.1:11434";
    let checks = 0;
    listener.mockImplementation(async () => {
      checks++;
      // Nothing there on the first attempt; Ollama is back for the second.
      if (checks === 1) throw { notListening: true, message: QUIET };
    });
    const fetchMock = vi.fn(async () => ndjsonResponse("back"));
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    const result = await runWithTimers(
      streamAgentChat(
        baseOpts(),
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {
          retries++;
        },
      ),
    );

    expect(result.content).toBe("back");
    expect(retries).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Checked before the slot and again right before the request is sent.
    expect(checks).toBe(3);
  });

  it("does NOT retry a 4xx error — propagates immediately", async () => {
    const fetchMock = vi.fn(
      async () => new Response("bad request", { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    await expect(
      runWithTimers(
        streamAgentChat(
          baseOpts(),
          MSGS,
          [],
          new AbortController().signal,
          () => {},
          () => {
            retries++;
          },
        ),
      ),
    ).rejects.toThrow(/400/);
    expect(retries).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after RETRY_MAX retries on persistent 5xx", async () => {
    const fetchMock = vi.fn(
      async () => new Response("still down", { status: 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    await expect(
      runWithTimers(
        streamAgentChat(
          baseOpts(),
          MSGS,
          [],
          new AbortController().signal,
          () => {},
          () => {
            retries++;
          },
        ),
      ),
    ).rejects.toThrow(/500/);
    // Initial attempt + RETRY_MAX retries.
    expect(fetchMock).toHaveBeenCalledTimes(RETRY_MAX + 1);
    expect(retries).toBe(RETRY_MAX);
  });

  it("does NOT retry a generic thrown Error — propagates immediately", async () => {
    // A non-network, non-5xx failure (e.g. a parse/logic error) must not be
    // re-streamed: the turn may not be idempotent.
    const fetchMock = vi.fn(async () => {
      throw new Error("unexpected token in JSON");
    });
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    await expect(
      runWithTimers(
        streamAgentChat(
          baseOpts(),
          MSGS,
          [],
          new AbortController().signal,
          () => {},
          () => {
            retries++;
          },
        ),
      ),
    ).rejects.toThrow(/unexpected token/);
    expect(retries).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry an AbortError thrown mid-stream", async () => {
    // An abort that is not yet reflected on `signal.aborted` still must not
    // trigger a retry — the user/timeout cancelled this turn deliberately.
    const fetchMock = vi.fn(async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    });
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    await expect(
      runWithTimers(
        streamAgentChat(
          baseOpts(),
          MSGS,
          [],
          new AbortController().signal,
          () => {},
          () => {
            retries++;
          },
        ),
      ),
    ).rejects.toThrow(/aborted/i);
    expect(retries).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a request-timeout error (transient transport fault)", async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("Ollama request timed out");
      return ndjsonResponse("recovered");
    });
    vi.stubGlobal("fetch", fetchMock);

    let retries = 0;
    const result = await runWithTimers(
      streamAgentChat(
        baseOpts(),
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {
          retries++;
        },
      ),
    );
    expect(result.content).toBe("recovered");
    expect(retries).toBe(1);
  });

  it("does not retry once the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchMock = vi.fn(async () => ndjsonResponse("unused"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      runWithTimers(
        streamAgentChat(
          baseOpts(),
          MSGS,
          [],
          ac.signal,
          () => {},
          () => {},
        ),
      ),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing is loaded", null],
    ["the chat is on Ollama", OLLAMA_STATUS],
  ])("sends an MLX run to the MLX server when %s", async (_when, serverStatus) => {
    const fetchMock = vi.fn(async (..._a: unknown[]) => new Response("no", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const opts = { ...baseOpts(), backend: "mlx" as const, serverStatus };
    await runWithTimers(
      streamAgentChat(
        opts,
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {},
      ),
    ).catch(() => {});
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:9/v1/chat/completions",
    );
  });
});

// Regression for the keep_alive cloud-routing bug: a `:cloud` model must NOT
// carry keep_alive (or options) — the cloud passthrough 400s on extra top-level
// fields. This asserts the OUTGOING request body, which the retry tests above
// never did (that's why the bug shipped). Theme: cloud tests must check the body.
describe("streamAgentChat — keep_alive gating (local vs cloud)", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function bodyFor(model: string): Promise<Record<string, unknown>> {
    let captured: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      captured = JSON.parse(String(init.body)) as Record<string, unknown>;
      return ndjsonResponse("ok");
    });
    vi.stubGlobal("fetch", fetchMock);
    await streamAgentChat(
      { ...baseOpts(), model },
      MSGS,
      [],
      new AbortController().signal,
      () => {},
      () => {},
    );
    return captured;
  }

  it("local Ollama model includes keep_alive", async () => {
    const body = await bodyFor("qwen2.5-coder:7b");
    // Settings-driven since 2026-06-11; "30m" is the layer default.
    expect(body.keep_alive).toBe("30m");
  });

  it("cloud-routed (:cloud) model OMITS keep_alive and options", async () => {
    const body = await bodyFor("deepseek-v4-pro:cloud");
    expect(body.keep_alive).toBeUndefined();
    expect(body.options).toBeUndefined();
  });
});

// Regression: the custom / OpenRouter backend formats its 5xx in Rust via
// reqwest's StatusCode Display ("custom backend 503 Service Unavailable: ..."),
// where the colon follows the reason phrase. The old digits-then-colon classifier
// (/\b5\d\d:/) never matched it, so transient cloud 5xx propagated with ZERO
// retries — the whole cloud agent path was un-retried and untested.
describe("streamAgentChat — custom/OpenRouter 5xx retry (Rust StatusCode Display)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    customMock.mockReset();
  });

  function runWithTimers<T>(p: Promise<T>): Promise<T> {
    const settled = p.then(
      (v) => ({ ok: true as const, v }),
      (e) => ({ ok: false as const, e }),
    );
    return vi
      .runAllTimersAsync()
      .then(() => settled.then((r) => (r.ok ? r.v : Promise.reject(r.e))));
  }

  it("retries a reqwest-Display 5xx ('503 Service Unavailable') and recovers", async () => {
    let call = 0;
    customMock.mockImplementation(async () => {
      call++;
      if (call === 1) {
        // Exact shape from custom_backend.rs: `custom backend {st}: {snippet}`.
        throw new Error(
          "custom backend 503 Service Unavailable: upstream busy",
        );
      }
      return { content: "recovered", tool_calls: [] };
    });

    let retries = 0;
    const result = await runWithTimers(
      streamAgentChat(
        { ...baseOpts(), backend: "openrouter" },
        MSGS,
        [],
        new AbortController().signal,
        () => {},
        () => {
          retries++;
        },
      ),
    );

    expect(result.content).toBe("recovered");
    expect(retries).toBe(1);
    expect(customMock).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a custom-backend 4xx (e.g. '400 Bad Request')", async () => {
    customMock.mockImplementation(async () => {
      throw new Error("custom backend 400 Bad Request: nope");
    });

    let retries = 0;
    await expect(
      runWithTimers(
        streamAgentChat(
          { ...baseOpts(), backend: "openrouter" },
          MSGS,
          [],
          new AbortController().signal,
          () => {},
          () => {
            retries++;
          },
        ),
      ),
    ).rejects.toThrow(/400 Bad Request/);
    expect(retries).toBe(0);
    expect(customMock).toHaveBeenCalledTimes(1);
  });
});

describe("Ollama failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws an error line that arrives in the stream", async () => {
    const lines =
      JSON.stringify({ message: { content: "part" } }) +
      "\n" +
      JSON.stringify({ error: "runner crashed" }) +
      "\n";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(lines, { status: 200 })));
    await expect(
      streamAgentChat(baseOpts(), MSGS, [], new AbortController().signal, () => {}, () => {}),
    ).rejects.toThrow("runner crashed");
  });

  it("keeps chat text out of the log for a rejected request", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 400 })));
    const msgs: Message[] = [{ conversation_id: 1, role: "user", content: "private words" }];
    await expect(
      streamAgentChat(baseOpts(), msgs, [], new AbortController().signal, () => {}, () => {}),
    ).rejects.toThrow("Ollama 400");
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private words");
    log.mockRestore();
  });
});
