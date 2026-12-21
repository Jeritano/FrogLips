import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AppSettings, ServerStatus } from "../../types";

// ── Module stubs ───────────────────────────────────────────────────────────
let settings: Partial<AppSettings> = {};
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsField: <T,>(sel: (s: AppSettings | null) => T) => sel(settings as AppSettings),
}));

const messagingSend = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("../../lib/tauri-api", () => ({
  api: {
    messagingHasToken: vi.fn(async () => true),
    messagingStart: vi.fn(async () => undefined),
    messagingStop: vi.fn(async () => undefined),
    messagingSend: (...a: unknown[]) => messagingSend(...a),
  },
}));

type Handler = (ev: { payload: unknown }) => void;
let inbound: Handler | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, h: Handler) => {
    inbound = h;
    return () => {
      inbound = null;
    };
  }),
}));

type RunOpts = { signal: AbortSignal; disabledTools?: string[]; egressPolicy?: { mode: string } };
const runAgentLoop = vi.fn<(o: RunOpts) => Promise<string | null>>();
vi.mock("../../lib/agent-loop", () => ({
  runAgentLoop: (o: RunOpts) => runAgentLoop(o),
}));

import { useMessagingGateway } from "../useMessagingGateway";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATUS = { running: true, model: "m", backend: "ollama" } as ServerStatus;

function Harness() {
  useMessagingGateway(STATUS);
  return null;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount() {
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => {
    root!.render(<Harness />);
  });
}

async function rerender() {
  await act(async () => {
    root!.render(<Harness />);
  });
}

async function deliver(sender: string, text = "hello") {
  await act(async () => {
    inbound?.({
      payload: { channel: "telegram", target: "chat-1", sender, senderName: "A", text },
    });
    await Promise.resolve();
  });
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

beforeEach(() => {
  settings = {
    messaging: { telegram: { enabled: true, allowed_user_ids: ["111"] } },
    disabled_tools: ["git_diff"],
  };
  messagingSend.mockClear();
  runAgentLoop.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host = null;
});

describe("useMessagingGateway", () => {
  it("runs an allowed message with the user's limits and replies to the sender", async () => {
    runAgentLoop.mockResolvedValue("the answer");
    await mount();
    await deliver("111");
    await flush();
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    const opts = runAgentLoop.mock.calls[0][0];
    expect(opts.disabledTools).toEqual(["git_diff"]);
    expect(opts.egressPolicy).toEqual({ mode: "deny" });
    expect(messagingSend).toHaveBeenCalledWith("telegram", "chat-1", "111", "the answer");
  });

  it("stays silent when the run produces no text", async () => {
    runAgentLoop.mockResolvedValue("   ");
    await mount();
    await deliver("111");
    await flush();
    expect(messagingSend).not.toHaveBeenCalled();
  });

  it("turning the channel off stops the running run and drops queued messages", async () => {
    let started = 0;
    runAgentLoop.mockImplementation(
      (o) =>
        new Promise((resolve) => {
          started++;
          o.signal.addEventListener("abort", () => resolve(null));
        }),
    );
    await mount();
    await deliver("111", "first");
    await deliver("111", "second");
    await flush();
    expect(started).toBe(1);

    settings = { ...settings, messaging: { telegram: { enabled: false, allowed_user_ids: ["111"] } } };
    await rerender();
    await flush();

    const firstSignal = runAgentLoop.mock.calls[0][0].signal;
    expect(firstSignal.aborted).toBe(true);
    expect(started).toBe(1); // the queued message never ran
    expect(messagingSend).not.toHaveBeenCalled();
  });

  it("removing a sender stops their run without a reply", async () => {
    runAgentLoop.mockImplementation(
      (o) => new Promise((resolve) => o.signal.addEventListener("abort", () => resolve("late"))),
    );
    await mount();
    await deliver("111");
    await flush();
    settings = { ...settings, messaging: { telegram: { enabled: true, allowed_user_ids: ["222"] } } };
    await rerender();
    await flush();
    expect(runAgentLoop.mock.calls[0][0].signal.aborted).toBe(true);
    expect(messagingSend).not.toHaveBeenCalled();
  });
});
