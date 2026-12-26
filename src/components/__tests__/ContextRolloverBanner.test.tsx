import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Conversation, Message, ServerStatus } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const runContinuation = vi.fn(async (..._a: unknown[]) => 99);
vi.mock("../../lib/auto-continue", async (orig) => {
  const real = await orig<typeof import("../../lib/auto-continue")>();
  return {
    ...real,
    shouldAutoContinue: () => true,
    runContinuation: (...a: unknown[]) => runContinuation(...a),
  };
});
vi.mock("../../lib/model-context-lookup", () => ({
  prefetchContextLength: vi.fn(async () => 8192),
  resolveContextTokens: () => 8192,
}));
vi.mock("../../lib/announce", () => ({ announce: vi.fn() }));
vi.mock("../../lib/diagnostics", () => ({ logDiag: vi.fn() }));

import { ContextRolloverBanner } from "../ContextRolloverBanner";
import { registerRemoteOllamaModels } from "../../lib/model-locality";

// The model list reported llama3:8b as running on this Mac.
registerRemoteOllamaModels([{ id: "llama3:8b", remote: false }]);

const CONV = { id: 5, title: "c", model: null, created_at: 1 } as Conversation;
const LOCAL = { running: true, backend: "ollama", model: "llama3:8b" } as ServerStatus;
const CLOUD = { ...LOCAL, model: "gpt-oss:120b-cloud" } as ServerStatus;
const msgs = (n: number, convId = 5) =>
  Array.from({ length: n }, (_, i) => ({ conversation_id: convId, role: i % 2 ? "assistant" : "user", content: "x" }) as Message);

let root: Root;
let el: HTMLElement;
const onContinued = vi.fn();
async function render(p: {
  status: ServerStatus;
  messages: Message[];
  isWorking?: boolean;
  conversation?: Conversation;
}) {
  await act(async () => {
    root.render(
      <ContextRolloverBanner
        conversation={p.conversation ?? CONV}
        onContinued={onContinued}
        status={p.status}
        messages={p.messages}
        isWorking={p.isWorking}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}
async function tick(sec: number) {
  for (let i = 0; i < sec; i++) {
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  runContinuation.mockReset();
  runContinuation.mockResolvedValue(99);
  onContinued.mockReset();
  el = document.createElement("div");
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("ContextRolloverBanner", () => {
  it("auto-continues a local chat that grew past the threshold while open", async () => {
    await render({ status: LOCAL, messages: msgs(6) });
    await render({ status: LOCAL, messages: msgs(8) });
    await tick(6);
    expect(runContinuation).toHaveBeenCalledTimes(1);
  });

  it("never auto-fires for a cloud model; the button names the provider", async () => {
    await render({ status: CLOUD, messages: msgs(6) });
    await render({ status: CLOUD, messages: msgs(8) });
    await tick(10);
    expect(runContinuation).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="ctx-rollover-continue"]')?.textContent).toContain(
      "Ollama Cloud",
    );
  });

  it("does not auto-fire on a chat that was only opened", async () => {
    await render({ status: LOCAL, messages: msgs(8) });
    await tick(10);
    expect(runContinuation).not.toHaveBeenCalled();
  });

  it("does not auto-fire when a long chat is opened and its messages load late", async () => {
    const other = { ...CONV, id: 6 } as Conversation;
    await render({ status: LOCAL, messages: msgs(2, 6), conversation: other });
    // Switch to conversation 5: the previous chat's rows are still shown...
    await render({ status: LOCAL, messages: msgs(2, 6) });
    // ...then its own messages arrive.
    await render({ status: LOCAL, messages: msgs(40) });
    await tick(10);
    expect(runContinuation).not.toHaveBeenCalled();
  });

  it("does not auto-fire when a restored chat loads after an empty first render", async () => {
    await render({ status: LOCAL, messages: [] });
    await render({ status: LOCAL, messages: msgs(40) });
    await tick(10);
    expect(runContinuation).not.toHaveBeenCalled();
  });

  it("auto-continues once a late-loaded chat then grows", async () => {
    await render({ status: LOCAL, messages: [] });
    await render({ status: LOCAL, messages: msgs(40) });
    await render({ status: LOCAL, messages: msgs(42) });
    await tick(6);
    expect(runContinuation).toHaveBeenCalledTimes(1);
  });

  it("stays hidden while a reply or run is in progress", async () => {
    await render({ status: LOCAL, messages: msgs(6), isWorking: true });
    await render({ status: LOCAL, messages: msgs(8), isWorking: true });
    await tick(10);
    expect(runContinuation).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="ctx-rollover"]')).toBeNull();
  });

  it("a failure is tried once, then waits for Try again", async () => {
    runContinuation.mockRejectedValue(new Error("boom"));
    await render({ status: LOCAL, messages: msgs(6) });
    await render({ status: LOCAL, messages: msgs(8) });
    await tick(30);
    expect(runContinuation).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="ctx-rollover-retry"]')).not.toBeNull();
  });

  it("skips backends that cannot summarize", async () => {
    await render({ status: { ...LOCAL, backend: "custom", model: "b1" } as ServerStatus, messages: msgs(8) });
    expect(el.querySelector('[data-testid="ctx-rollover"]')).toBeNull();
  });
});

describe("ContextRolloverBanner switching chats", () => {
  it("cancels a summary that belongs to the chat left behind", async () => {
    let finish: (id: number) => void = () => {};
    let signal: AbortSignal | undefined;
    runContinuation.mockImplementation((...a: unknown[]) => {
      signal = a[3] as AbortSignal;
      return new Promise<number>((res) => (finish = res));
    });
    await render({ status: LOCAL, messages: msgs(6) });
    await render({ status: LOCAL, messages: msgs(8) });
    await tick(6);
    expect(runContinuation).toHaveBeenCalledTimes(1);
    const other = { ...CONV, id: 6 } as Conversation;
    await render({ status: LOCAL, messages: msgs(8, 6), conversation: other });
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(99));
    expect(onContinued).not.toHaveBeenCalled();
  });
});
