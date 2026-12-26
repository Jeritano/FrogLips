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
let workspace: { workspace_root: string | null; unavailable: string | null } = {
  workspace_root: "/ws",
  unavailable: null,
};
vi.mock("../../lib/tauri-api", () => ({
  api: {
    agentWorkspaceStatus: vi.fn(async () => workspace),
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

type RunOpts = {
  signal: AbortSignal;
  disabledTools?: string[];
  mcpServerConfigs?: unknown[];
  egressPolicy?: { mode: string };
  workspaceRoot?: string | null;
  workspacePinned?: boolean;
  injectSkills?: boolean;
};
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

async function deliver(sender: string, text = "hello", isDirect = true) {
  const target = isDirect ? "chat-1" : "room-1";
  await act(async () => {
    inbound?.({
      payload: { channel: "telegram", target, sender, senderName: "A", text, isDirect },
    });
    await Promise.resolve();
  });
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

beforeEach(() => {
  settings = {
    messaging: { telegram: { enabled: true, allowed_user_ids: ["111"] } },
    disabled_tools: ["git_diff"],
    mcp_servers: [{ name: "srv", command: "x", enabled: false }] as AppSettings["mcp_servers"],
  };
  workspace = { workspace_root: "/ws", unavailable: null };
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
    expect(opts.mcpServerConfigs).toEqual(settings.mcp_servers);
    expect(opts.workspaceRoot).toBe("/ws");
    expect(opts.workspacePinned).toBe(true);
    expect(opts.injectSkills).toBeFalsy();
    expect(messagingSend).toHaveBeenCalledWith("telegram", "chat-1", "111", "the answer");
  });

  it("an unrelated settings save does not restart the channels", async () => {
    const { api } = await import("../../lib/tauri-api");
    await mount();
    await flush();
    vi.mocked(api.messagingStart).mockClear();
    vi.mocked(api.messagingStop).mockClear();
    settings = JSON.parse(JSON.stringify(settings)); // a new blob, same values
    await rerender();
    await flush();
    expect(api.messagingStart).not.toHaveBeenCalled();
    expect(api.messagingStop).not.toHaveBeenCalled();
  });

  it("does not run while the workspace folder is unavailable", async () => {
    workspace = { workspace_root: null, unavailable: "/gone" };
    runAgentLoop.mockResolvedValue("the answer");
    await mount();
    await deliver("111");
    await flush();
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(messagingSend).toHaveBeenCalledTimes(1);
    expect(messagingSend.mock.calls[0].slice(0, 3)).toEqual(["telegram", "chat-1", "111"]);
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

  it("turning group answers off stops group work but keeps direct messages", async () => {
    settings = {
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ["111"], allow_groups: true } },
    };
    const ran: string[] = [];
    runAgentLoop.mockImplementation(
      (o) =>
        new Promise((resolve) => {
          const msgs = (o as unknown as { messages: { content: string }[] }).messages;
          ran.push(msgs[msgs.length - 1].content);
          o.signal.addEventListener("abort", () => resolve("late"));
          if (ran.length > 1) resolve("direct answer");
        }),
    );
    await mount();
    await deliver("111", "group one", false);
    await deliver("111", "group two", false);
    await deliver("111", "direct", true);
    await flush();
    expect(ran).toHaveLength(1);

    settings = {
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ["111"], allow_groups: false } },
    };
    await rerender();
    await flush();
    await flush();

    expect(runAgentLoop.mock.calls[0][0].signal.aborted).toBe(true);
    // The queued group message never ran; the direct one did and was answered.
    expect(ran).toHaveLength(2);
    expect(ran[1]).toContain("direct");
    expect(messagingSend).toHaveBeenCalledTimes(1);
    expect(messagingSend).toHaveBeenCalledWith("telegram", "chat-1", "111", "direct answer");
  });
});
