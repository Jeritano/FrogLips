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

let replyIds = 0;

async function deliver(
  sender: string,
  text = "hello",
  isDirect = true,
  target = isDirect ? "chat-1" : "room-1",
) {
  const replyTo = `reply-${++replyIds}`;
  await act(async () => {
    inbound?.({
      payload: { channel: "telegram", target, sender, senderName: "A", text, isDirect, replyTo },
    });
    await Promise.resolve();
  });
  return replyTo;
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
  replyIds = 0;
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
    const id = await deliver("111");
    await flush();
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    const opts = runAgentLoop.mock.calls[0][0];
    expect(opts.disabledTools).toEqual(["git_diff"]);
    expect(opts.egressPolicy).toEqual({ mode: "deny" });
    expect(opts.mcpServerConfigs).toEqual(settings.mcp_servers);
    expect(opts.workspaceRoot).toBe("/ws");
    expect(opts.workspacePinned).toBe(true);
    expect(opts.injectSkills).toBeFalsy();
    expect(messagingSend).toHaveBeenCalledWith("telegram", "chat-1", "111", id, "the answer");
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
    expect(messagingSend.mock.calls[0].slice(0, 4)).toEqual([
      "telegram",
      "chat-1",
      "111",
      "reply-1",
    ]);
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
    const direct = await deliver("111", "direct", true);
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
    expect(messagingSend).toHaveBeenCalledWith(
      "telegram",
      "chat-1",
      "111",
      direct,
      "direct answer",
    );
  });

  it("answers each message under its own id and keeps direct history out of group runs", async () => {
    settings = {
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ["111"], allow_groups: true } },
    };
    const seen: string[][] = [];
    runAgentLoop.mockImplementation(async (o) => {
      const msgs = (o as unknown as { messages: { content: string }[] }).messages;
      seen.push(msgs.map((x) => x.content));
      return `answer ${seen.length}`;
    });
    await mount();
    // One room, first as a direct chat, then as a group.
    const first = await deliver("111", "private note", true, "room-x");
    await flush();
    const second = await deliver("111", "hello all", false, "room-x");
    await flush();
    const third = await deliver("111", "and again", true, "room-x");
    await flush();
    expect(messagingSend.mock.calls).toEqual([
      ["telegram", "room-x", "111", first, "answer 1"],
      ["telegram", "room-x", "111", second, "answer 2"],
      ["telegram", "room-x", "111", third, "answer 3"],
    ]);
    // The group run saw only its own message.
    expect(seen[1]).toHaveLength(1);
    expect(seen[1].join("\n")).not.toContain("private note");
    expect(seen[1].join("\n")).not.toContain("answer 1");
    // The direct conversation keeps its own history.
    expect(seen[2].join("\n")).toContain("private note");
    expect(seen[2].join("\n")).toContain("answer 1");
    expect(seen[2].join("\n")).not.toContain("hello all");
  });

  it("keeps a direct history to its sender when another person later has the room alone", async () => {
    settings = {
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ["111", "222"] } },
    };
    const seen: string[][] = [];
    runAgentLoop.mockImplementation(async (o) => {
      const msgs = (o as unknown as { messages: { content: string }[] }).messages;
      seen.push(msgs.map((x) => x.content));
      return `answer ${seen.length}`;
    });
    await mount();
    await deliver("111", "first person's note", true, "room-x");
    await flush();
    await deliver("222", "second person here", true, "room-x");
    await flush();
    await deliver("111", "first person again", true, "room-x");
    await flush();
    // The second person's run is given nothing from the first exchange.
    expect(seen[1]).toHaveLength(1);
    expect(seen[1].join("\n")).not.toContain("first person's note");
    expect(seen[1].join("\n")).not.toContain("answer 1");
    // The first person's conversation goes on with its own history.
    expect(seen[2].join("\n")).toContain("first person's note");
    expect(seen[2].join("\n")).toContain("answer 1");
    expect(seen[2].join("\n")).not.toContain("second person here");
  });

  it("forgets a group history once anyone who wrote in it is removed", async () => {
    const allow = (ids: string[]) => ({
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ids, allow_groups: true } },
    });
    settings = allow(["111", "222"]);
    const seen: string[][] = [];
    runAgentLoop.mockImplementation(async (o) => {
      const msgs = (o as unknown as { messages: { content: string }[] }).messages;
      seen.push(msgs.map((x) => x.content));
      return `answer ${seen.length}`;
    });
    await mount();
    await deliver("111", "from the first", false);
    await flush();
    await deliver("222", "from the second", false);
    await flush();
    // The group history is shared by the room while both stay allowed.
    expect(seen[1].join("\n")).toContain("from the first");

    settings = allow(["222"]);
    await rerender();
    await deliver("222", "after removal", false);
    await flush();
    expect(seen[2]).toHaveLength(1);
    expect(seen[2].join("\n")).not.toContain("from the first");
  });

  it("does not keep a group history whose writer was removed during a run", async () => {
    const allow = (ids: string[]) => ({
      ...settings,
      messaging: { telegram: { enabled: true, allowed_user_ids: ids, allow_groups: true } },
    });
    settings = allow(["111", "222"]);
    const seen: string[][] = [];
    let release: (() => void) | null = null;
    runAgentLoop.mockImplementation(async (o) => {
      const msgs = (o as unknown as { messages: { content: string }[] }).messages;
      seen.push(msgs.map((x) => x.content));
      if (seen.length === 2) await new Promise<void>((r) => (release = r));
      return `answer ${seen.length}`;
    });
    await mount();
    await deliver("111", "from the first", false);
    await flush();
    await deliver("222", "from the second", false);
    await flush();
    expect(seen).toHaveLength(2);
    // The first writer is removed while the second one's run is still going.
    settings = allow(["222"]);
    await rerender();
    await act(async () => release?.());
    await flush();
    await deliver("222", "next", false);
    await flush();
    expect(seen[2]).toHaveLength(1);
    expect(seen[2].join("\n")).not.toContain("from the first");
  });
});
