/**
 * What a flow run is allowed to do: the folder it runs in, the limits it loads,
 * the yes/no questions between cards, and the tools a card hands its sub-runs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowCard, WorkflowGraph } from "../../../types";
import type { AgentRunOptions } from "../../agent-loop";

const h = vi.hoisted(() => ({
  runAgentLoop: vi.fn<(opts: AgentRunOptions) => Promise<string | null>>(),
  lease: { token: "t", workspace_root: "/proj" as string | null, unavailable: null as string | null },
  settings: vi.fn(async () => ({
    disabled_tools: ["clipboard_get"],
    mcp_servers: [{ name: "docs" }],
  })),
  policy: vi.fn(async () => ({ source_path: "/proj/.froglips/policy.json" })),
  ended: [] as string[],
}));

vi.mock("../../agent-loop", () => ({ runAgentLoop: h.runAgentLoop }));
vi.mock("../../tauri-api", async () => ({
  api: {
    ...(await import("./run-env-mock")).RUN_ENV_API,
    agentRunBegin: async () => ({ ...h.lease }),
    agentRunEnd: async (token: string) => {
      h.ended.push(token);
      return true;
    },
    settingsGet: h.settings,
    policyLoad: h.policy,
    workflowRunRecord: async () => 1,
  },
}));
vi.mock("../../agent-presets", () => ({
  loadAllPresets: () => [
    { id: "general", name: "General", description: "", allowedTools: [] },
    { id: "reader", name: "Reader", description: "", allowedTools: ["read_file"] },
    {
      id: "wide",
      name: "Wide",
      description: "",
      allowedTools: ["read_file", "run_shell", "web_fetch"],
    },
    { id: "summarizer", name: "Summarizer", description: "", allowedTools: [] },
  ],
}));

import { runWorkflow } from "../runner";
import { FlowBlockedError } from "../review";

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: `Card ${id}`,
    preset: "reader",
    prompt: `prompt ${id}`,
    tools: [],
    schedule: null,
    backend: null,
    armedWorkspace: "/proj",
    x: 0,
    y: 0,
    ...over,
  };
}

function chain(...cards: WorkflowCard[]): WorkflowGraph {
  return {
    cards,
    edges: cards.slice(1).map((c, i) => ({ from: cards[i].id, to: c.id })),
  };
}

const ranCards = () =>
  h.runAgentLoop.mock.calls.map((c) =>
    // The card prompt is the LAST user message (a handoff sits before it).
    [...c[0].messages].reverse().find((m) => m.role === "user")?.content,
  );

beforeEach(() => {
  h.runAgentLoop.mockReset();
  h.runAgentLoop.mockResolvedValue("done");
  h.lease = { token: "t", workspace_root: "/proj", unavailable: null };
  h.settings.mockClear();
  h.policy.mockClear();
  h.ended.length = 0;
});

describe("run environment", () => {
  it("runs every card in the leased folder with the user's limits", async () => {
    await runWorkflow(chain(card("a")), {}, { model: "m" });
    const opts = h.runAgentLoop.mock.calls[0][0];
    expect(opts.workspaceRoot).toBe("/proj");
    expect(opts.projectPolicy).toEqual({
      source_path: "/proj/.froglips/policy.json",
    });
    expect(opts.disabledTools).toEqual(["clipboard_get"]);
    expect(opts.mcpServerConfigs).toEqual([{ name: "docs" }]);
    expect(h.policy).toHaveBeenCalledWith("/proj");
    expect(h.ended).toEqual(["t"]);
  });

  it("does not start when the tool settings cannot be read", async () => {
    h.settings.mockRejectedValueOnce(new Error("disk"));
    await expect(
      runWorkflow(chain(card("a")), {}, { model: "m" }),
    ).rejects.toThrow(/tool settings/);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
    expect(h.ended).toEqual(["t"]);
  });

  it("does not start while the chosen folder is unavailable", async () => {
    h.lease = { token: "t", workspace_root: null, unavailable: "/Volumes/X" };
    await expect(
      runWorkflow(chain(card("a")), {}, { model: "m" }),
    ).rejects.toThrow(/\/Volumes\/X/);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });
});

describe("approved folder", () => {
  it("refuses an auto-approved card approved for another folder", async () => {
    const run = runWorkflow(
      chain(card("a", { unattended: true, armedWorkspace: "/elsewhere" })),
      {},
      { model: "m" },
    );
    await expect(run).rejects.toBeInstanceOf(FlowBlockedError);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it("lets a manual run go ahead for a card with no recorded folder", async () => {
    await runWorkflow(
      chain(card("a", { unattended: true, armedWorkspace: null })),
      {},
      { model: "m" },
    );
    expect(h.runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it("refuses a scheduled run of a card with no recorded folder", async () => {
    await expect(
      runWorkflow(
        chain(card("a", { armedWorkspace: null })),
        {},
        { model: "m", scheduled: true },
      ),
    ).rejects.toThrow(/not been approved for a folder/);
  });
});

describe("yes/no question between cards", () => {
  const gate = (over: Partial<WorkflowCard> = {}) =>
    card("a", {
      nodeConfig: { confirmBeforeNext: "Do you own it?" },
      ...over,
    });

  it("continues only after an explicit Yes", async () => {
    const askToContinue = vi.fn(async () => true);
    const r = await runWorkflow(chain(gate(), card("b")), {}, {
      model: "m",
      askToContinue,
    });
    expect(askToContinue).toHaveBeenCalledWith(
      expect.objectContaining({ question: "Do you own it?", report: "done" }),
    );
    expect(r.halted).toBeUndefined();
    expect(ranCards()).toEqual(["prompt a", "prompt b"]);
  });

  it("stops on No", async () => {
    const r = await runWorkflow(chain(gate(), card("b")), {}, {
      model: "m",
      askToContinue: async () => false,
    });
    expect(r.halted?.cardId).toBe("a");
    expect(ranCards()).toEqual(["prompt a"]);
  });

  it("stops when there is nobody to ask", async () => {
    const r = await runWorkflow(chain(gate(), card("b")), {}, { model: "m" });
    expect(r.halted?.cardId).toBe("a");
    expect(ranCards()).toEqual(["prompt a"]);
  });

  it("stops when asking fails", async () => {
    const r = await runWorkflow(chain(gate(), card("b")), {}, {
      model: "m",
      askToContinue: async () => {
        throw new Error("no window");
      },
    });
    expect(r.halted?.cardId).toBe("a");
  });

  it("asks after an old authorization card that has no question of its own", async () => {
    const askToContinue = vi.fn(async () => false);
    const old = card("a", {
      nodeConfig: { haltWhen: { key: "authorized", equals: "no" } },
    });
    const r = await runWorkflow(chain(old, card("b")), {}, {
      model: "m",
      askToContinue,
    });
    expect(askToContinue).toHaveBeenCalledTimes(1);
    expect(r.halted?.cardId).toBe("a");
    expect(ranCards()).toEqual(["prompt a"]);
  });

  it("asks the skipped question when a run starts after the gate", async () => {
    await expect(
      runWorkflow(chain(gate(), card("b")), {}, {
        model: "m",
        startCardId: "b",
        askToContinue: async () => false,
      }),
    ).rejects.toThrow(/not answered with Yes/);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it("runs one card alone after a Yes to the question before it", async () => {
    await runWorkflow(chain(gate(), card("b"), card("c")), {}, {
      model: "m",
      startCardId: "b",
      onlyStartCard: true,
      askToContinue: async () => true,
    });
    expect(ranCards()).toEqual(["prompt b"]);
  });
});

describe("tools", () => {
  it("an empty role list stays unrestricted; a card list is passed as is", async () => {
    await runWorkflow(
      chain(card("a", { preset: "general" }), card("b", { tools: ["read_file"] })),
      {},
      { model: "m" },
    );
    const [a, b] = h.runAgentLoop.mock.calls.map((c) => c[0].toolAllowlist);
    expect(a).toBeUndefined();
    expect(b).toEqual(["read_file"]);
  });

  it("a router route never adds tools the card does not have", async () => {
    // Every call (the classifier and the chosen route) answers "1".
    h.runAgentLoop.mockResolvedValue("1");
    await runWorkflow(
      chain(
        card("r", {
          tools: ["read_file"],
          nodeType: "router",
          nodeConfig: {
            routes: [
              { label: "big", when: "always", preset: "wide", model: null, backend: null },
            ],
          },
        }),
      ),
      {},
      { model: "m" },
    );
    expect(h.runAgentLoop.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [o] of h.runAgentLoop.mock.calls) {
      for (const t of o.toolAllowlist ?? ["(all)"]) {
        expect(["read_file", "__no_tools__"]).toContain(t);
      }
    }
  });

  it("swaps a retired password card for the current one at run time", async () => {
    await runWorkflow(
      chain(
        card("p", {
          tools: ["run_shell", "ask_user"],
          unattended: true,
          prompt:
            "Only if the user explicitly provides a password to test, hash it.",
        }),
      ),
      {},
      { model: "m" },
    );
    const opts = h.runAgentLoop.mock.calls[0][0];
    expect(opts.toolAllowlist).not.toContain("run_shell");
    expect(opts.toolAllowlist).not.toContain("ask_user");
  });
});

describe("web requests from a card that sees local data", () => {
  it("holds them to the sites its prompt names until the user allows any site", async () => {
    const both = card("a", {
      tools: ["read_file", "web_fetch"],
      unattended: true,
      prompt: "Check https://status.example.com/api and report.",
    });
    await runWorkflow(chain(both), {}, { model: "m" });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy).toEqual({
      mode: "deny",
      allowedHosts: ["status.example.com"],
    });

    h.runAgentLoop.mockClear();
    await runWorkflow(chain({ ...both, egressAck: true }), {}, { model: "m" });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy).toEqual({
      mode: "allow",
    });
  });

  it("gives every card the rule until the user allows any site for it", async () => {
    const reader = card("a");
    const fetcher = card("b", { tools: ["web_fetch"] });
    await runWorkflow(chain(reader, fetcher), {}, { model: "m" });
    expect(h.runAgentLoop.mock.calls[1][0].egressPolicy?.mode).toBe("deny");

    // A web-only card is held too: the agent loop applies the rule once a
    // page or another card's text is in the run.
    h.runAgentLoop.mockClear();
    await runWorkflow(chain(fetcher), {}, { model: "m" });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy).toEqual({
      mode: "deny",
      allowedHosts: [],
    });

    h.runAgentLoop.mockClear();
    await runWorkflow(chain({ ...fetcher, egressAck: true }), {}, { model: "m" });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy).toEqual({
      mode: "allow",
    });
  });

  it("runs an auto-approved card with shell commands only once any site is allowed", async () => {
    const shell = card("a", {
      preset: "wide",
      unattended: true,
      prompt: "Check https://status.example.com/api and report.",
    });
    for (const scheduled of [false, true]) {
      await expect(
        runWorkflow(chain(card("r"), shell), {}, { model: "m", scheduled }),
      ).rejects.toMatchObject({
        reason: "egress",
        message: expect.stringContaining("any site"),
      });
    }
    await expect(
      runWorkflow(
        chain({ ...shell, egressAck: false }),
        {},
        { model: "m", scheduled: true },
      ),
    ).rejects.toBeInstanceOf(FlowBlockedError);
    expect(h.runAgentLoop).not.toHaveBeenCalled();

    await runWorkflow(chain({ ...shell, egressAck: true }), {}, {
      model: "m",
      scheduled: true,
    });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy).toEqual({
      mode: "allow",
    });
  });

  it("does not ask about sites for a card whose shell commands need approval", async () => {
    // Without auto-approve its shell calls are refused, so only the web rule applies.
    const asks = card("a", {
      tools: ["read_file", "web_fetch", "run_shell"],
      prompt: "Check https://status.example.com/api.",
    });
    await runWorkflow(chain(asks), {}, {
      model: "m",
      requestConfirmation: async () => ({ approve: false, reason: "user_deny" }),
    });
    expect(h.runAgentLoop.mock.calls[0][0].egressPolicy?.mode).toBe("deny");
  });

  it("a verify command that cannot run fails its card and the run", async () => {
    h.runAgentLoop.mockResolvedValue("SCORE: 95");
    const critic = card("v", {
      tools: ["read_file"],
      unattended: true,
      egressAck: true,
      nodeType: "critic",
      nodeConfig: { verifyCmd: "npm\ttest", maxIters: 2 },
    });
    const result = await runWorkflow(chain(critic), {}, { model: "m" });
    expect(result.status).toBe("failed");
    expect(result.cards[0]).toMatchObject({
      status: "error",
      error: expect.stringContaining("verify command did not run"),
    });
  });

  it("pins every card to the folder the flow holds", async () => {
    await runWorkflow(chain(card("a")), {}, { model: "m" });
    const opts = h.runAgentLoop.mock.calls[0][0];
    expect(opts.workspaceRoot).toBe("/proj");
    expect(opts.workspacePinned).toBe(true);
  });
});
