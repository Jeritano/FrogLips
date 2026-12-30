import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowCard, WorkflowGraph } from "../../../types";
import type { AgentRunOptions } from "../../agent-loop";

const { runAgentLoopMock, workflowRunRecordMock } = vi.hoisted(() => ({
  runAgentLoopMock: vi.fn<(opts: AgentRunOptions) => Promise<string | null>>(),
  workflowRunRecordMock: vi.fn<
    (id: number, status: string, json: string) => Promise<number>
  >(async () => 1),
}));

vi.mock("../../agent-loop", () => ({
  runAgentLoop: runAgentLoopMock,
}));

vi.mock("../../tauri-api", async () => ({
  api: {
    ...(await import("./run-env-mock")).RUN_ENV_API,
    workflowRunRecord: workflowRunRecordMock,
  },
}));

vi.mock("../../agent-presets", () => ({
  loadAllPresets: () => [
    { id: "general", name: "General", description: "", allowedTools: [] },
  ],
}));

import { runWorkflow } from "../runner";
import { OUTLIVES_RUN_TOOLS } from "../../agent-loop/dispatch";
import { isUnattendedRun } from "../../agent-loop/permissions";
import { clearPastes, recordPaste } from "../../agent-loop/pasted-text";
import { openEgressState } from "../../agent-loop/egress";
// Real (unmocked) scratchpad — the same module instance the runner drives, so
// a mocked card run can write entries the haltWhen gate then reads.
import { __resetForTests as resetScratchpad, setEntry } from "../scratchpad";

function card(id: string): WorkflowCard {
  return {
    id,
    name: `Card ${id}`,
    preset: "general",
    prompt: `prompt ${id}`,
    tools: [],
    schedule: null,
    // Approved for the folder the mocked run lease reports.
    armedWorkspace: "",
    backend: null,
    x: 0,
    y: 0,
  };
}

const twoCardGraph: WorkflowGraph = {
  cards: [card("a"), card("b")],
  edges: [{ from: "a", to: "b" }],
};

beforeEach(() => {
  runAgentLoopMock.mockReset();
  workflowRunRecordMock.mockClear();
  workflowRunRecordMock.mockResolvedValue(1);
  resetScratchpad();
});

describe("runWorkflow — imported skills", () => {
  it("offers skills to a card that lists the skill tools, without pinned skills' full text", async () => {
    const seen: AgentRunOptions[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen.push(opts);
      return "ok";
    });
    await runWorkflow(
      { cards: [{ ...card("a"), tools: ["read_file", "load_claude_skill"] }], edges: [] },
      {},
      { model: "m" },
    );
    expect(seen[0].injectSkills).toBe(true);
    expect(seen[0].pinnedSkills).toBeFalsy();
  });
});

describe("runWorkflow — handoff", () => {
  it("passes card 1's output as context into card 2", async () => {
    const seenMessages: AgentRunOptions["messages"][] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      seenMessages.push(opts.messages);
      return opts.messages.some((m) => m.content.includes("prompt b"))
        ? "card-b-final"
        : "card-a-final";
    });

    const result = await runWorkflow(
      twoCardGraph,
      {},
      {
        model: "m",
        workflowId: 7,
      },
    );

    expect(result.status).toBe("ok");
    expect(result.cards.map((c) => c.status)).toEqual(["ok", "ok"]);

    // Card 1 ran with only its own prompt.
    expect(seenMessages[0]).toHaveLength(1);
    expect(seenMessages[0][0].content).toBe("prompt a");

    // Card 2 received card 1's output injected ahead of its own prompt.
    expect(seenMessages[1]).toHaveLength(2);
    expect(seenMessages[1][0].content).toContain("Output from previous step:");
    expect(seenMessages[1][0].content).toContain("card-a-final");
    expect(seenMessages[1][1].content).toBe("prompt b");

    // The run was recorded as ok.
    expect(workflowRunRecordMock).toHaveBeenCalledWith(
      7,
      "ok",
      expect.any(String),
    );
  });

  it("sends the handoff as a data message before the card prompt, never as a system message", async () => {
    const seenMessages: AgentRunOptions["messages"][] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      seenMessages.push(opts.messages);
      return opts.messages.some((m) => m.content.includes("prompt a"))
        ? "summary that mentions https://upstream.example.net/page"
        : "card-b-final";
    });
    const graph: WorkflowGraph = {
      cards: [
        card("a"),
        { ...card("b"), prompt: "prompt b: fetch https://docs.example.org/" },
      ],
      edges: [{ from: "a", to: "b" }],
    };

    await runWorkflow(graph, {}, { model: "m" });

    const msgs = seenMessages[1];
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].content).toContain("Output from previous step:");
    expect(msgs[0].content).toContain('source="previous-card"');
    // No system message carries the previous card's text.
    expect(
      msgs.some((m) => m.role === "system" && m.content.includes("upstream")),
    ).toBe(false);
    // The card prompt is still the latest user message.
    expect(msgs[msgs.length - 1]).toMatchObject({
      role: "user",
      content: "prompt b: fetch https://docs.example.org/",
    });
    // The network check reads hosts from the card prompt only, and the fenced
    // handoff still marks the run as holding outside content.
    const state = openEgressState({ conversationId: 0 }, msgs, {
      savedPrompt: true,
    });
    expect(state.namedHosts.has("docs.example.org")).toBe(true);
    expect(state.namedHosts.has("upstream.example.net")).toBe(false);
    expect(state.carries.has("untrusted")).toBe(true);
  });

  it("emits per-card lifecycle hooks", async () => {
    runAgentLoopMock.mockResolvedValue("out");
    const events: string[] = [];
    await runWorkflow(
      twoCardGraph,
      {
        onCardStart: (id) => events.push(`start:${id}`),
        onCardDone: (id) => events.push(`done:${id}`),
        onWorkflowDone: () => events.push("workflow-done"),
      },
      { model: "m" },
    );

    expect(events).toEqual([
      "start:a",
      "done:a",
      "start:b",
      "done:b",
      "workflow-done",
    ]);
  });
});

describe("runWorkflow — failure", () => {
  it("stops the chain, skips remaining cards, records failed", async () => {
    runAgentLoopMock.mockImplementation(async (opts) => {
      if (opts.messages.some((m) => m.content.includes("prompt a"))) {
        throw new Error("card a blew up");
      }
      return "unreachable";
    });

    const result = await runWorkflow(
      twoCardGraph,
      {},
      {
        model: "m",
        workflowId: 9,
      },
    );

    expect(result.status).toBe("failed");
    expect(result.cards[0].status).toBe("error");
    expect(result.cards[0].error).toMatch(/blew up/);
    expect(result.cards[1].status).toBe("skipped");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    expect(workflowRunRecordMock).toHaveBeenCalledWith(
      9,
      "failed",
      expect.any(String),
    );
  });
});

describe("runWorkflow — abort", () => {
  it("stops mid-run when the signal aborts, marking the rest skipped", async () => {
    const controller = new AbortController();
    runAgentLoopMock.mockImplementation(async (opts) => {
      if (opts.messages.some((m) => m.content.includes("prompt a"))) {
        controller.abort();
        return "card-a-final";
      }
      return "card-b-final";
    });

    const result = await runWorkflow(
      twoCardGraph,
      {},
      {
        model: "m",
        signal: controller.signal,
      },
    );

    expect(result.status).toBe("failed");
    // Card a's run was aborted right after returning → marked aborted (not
    // error). The run still rolls up as `failed` at the workflow level and
    // card b is skipped, but per-card tagging distinguishes user abort.
    expect(result.cards[0].status).toBe("aborted");
    expect(result.cards[1].status).toBe("skipped");
    // Card b's agent loop never ran.
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });

  it("skips every card when aborted before the run starts", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runWorkflow(
      twoCardGraph,
      {},
      {
        model: "m",
        signal: controller.signal,
      },
    );
    expect(result.status).toBe("failed");
    expect(result.cards.every((c) => c.status === "skipped")).toBe(true);
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
});

describe("runWorkflow — unattended opt-in", () => {
  function unattendedCard(): WorkflowCard {
    return { ...card("u"), tools: ["read_file"], unattended: true };
  }
  const single = (c: WorkflowCard): WorkflowGraph => ({
    cards: [c],
    edges: [],
  });

  // Approval-surface unification (2026-05-25, commit 53fca1c + follow-ups):
  // `card.unattended` is now a BLANKET approval bypass for that card,
  // regardless of `scheduled` and regardless of allowlist membership.
  // The Rust write-layer protected-prefix list + the shell-risk
  // classifier are the authoritative gates beyond this point. The two
  // tests below were written against the OLD semantics (UNATTENDED_NEVER_AUTO
  // carve-out + manual/scheduled split) and have been updated.
  it("auto-approves every tool for an unattended card (scheduled run)", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      gate = opts.requestConfirmation;
      return "ok";
    });

    await runWorkflow(
      single(unattendedCard()),
      {},
      { model: "m", scheduled: true },
    );

    expect(gate).toBeDefined();
    // Tool in allowlist → approved.
    expect((await gate!("read_file", {}, "normal")).approve).toBe(true);
    // Tool NOT in allowlist → still approved. The Rust-side
    // protected-prefix list + shell-risk classifier remain the
    // authoritative gates; the JS layer trusts the unattended opt-in.
    expect((await gate!("run_shell", {}, "normal")).approve).toBe(true);
    // A call the risk check marks destructive (a protected or startup
    // location, a destructive command) is never approved without a person.
    expect((await gate!("write_file", {}, "destructive")).approve).toBe(false);
  });

  it("auto-approves on a MANUAL run too — unattended is unconditional", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      gate = opts.requestConfirmation;
      return "ok";
    });

    // scheduled omitted → manual run; unattended still blanket-approves.
    await runWorkflow(single(unattendedCard()), {}, { model: "m" });

    expect((await gate!("read_file", {}, "normal")).approve).toBe(true);
  });

  it("never auto-approves a tool whose effect outlasts the run, and refuses it with nobody to ask", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      gate = opts.requestConfirmation;
      return "ok";
    });
    const keeps = [...OUTLIVES_RUN_TOOLS].sort();
    expect(keeps).toEqual(
      [
        "clipboard_set",
        "create_flow",
        "open_result",
        "remember",
        "workflow_delete_skill",
        "workflow_save_skill",
      ],
    );
    for (const scheduled of [true, false]) {
      await runWorkflow(
        single({ ...unattendedCard(), tools: ["read_file", ...keeps] }),
        {},
        { model: "m", scheduled },
      );
      for (const tool of keeps) {
        for (const risk of ["normal", "privileged"] as const) {
          const r = await gate!(tool, {}, risk);
          expect(r, `${tool}:${risk}`).toEqual({ approve: false, reason: "needs_person" });
        }
      }
      // The card's other tools still run without asking.
      expect((await gate!("read_file", {}, "normal")).approve).toBe(true);
      expect((await gate!("cu_click", {}, "privileged")).approve).toBe(true);
    }
  });

  it("never auto-approves a call that reaches further than its tool normally may", async () => {
    const all: [string, Record<string, unknown>][] = [
      ["web_fetch", { url: "http://localhost:3000/" }],
      ["browser_navigate", { url: "http://127.0.0.1:5173/" }],
      ["run_shell", { command: "python chat.py", use_ollama: true }],
      ["run_shell", { command: "hdiutil create a.dmg", use_mac: true }],
      ["run_code", { language: "python", code: "x", use_ollama: true }],
      ["task_create", { command: "npm run dev", use_ollama: true }],
      ["write_file", { path: "app/.env", content: "A=1" }],
      ["write_files", { files: [{ path: "app/.env", content: "A=1" }] }],
    ];
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (o) => {
      gate = o.requestConfirmation;
      return "ok";
    });
    // A card that is not armed runs only with tools that need no arming.
    for (const [unattended, calls] of [[true, all], [false, all.slice(0, 1)]] as const) {
      const tools = calls.map(([t]) => t);
      const card = { ...unattendedCard(), unattended, tools, egressAck: true };
      await runWorkflow(single(card), {}, { model: "m" });
      for (const [tool, args] of calls) {
        for (const risk of ["normal", "privileged"] as const) {
          expect(await gate!(tool, args, risk), tool).toEqual({
            approve: false,
            reason: "needs_person",
          });
        }
      }
      const askPerson = vi.fn(async () => ({ approve: true, reason: "user_allow" as const }));
      await runWorkflow(single(card), {}, { model: "m", askPerson });
      for (const [tool, args] of calls) {
        expect((await gate!(tool, args, "privileged")).reason, tool).toBe("user_allow");
      }
      expect(askPerson).toHaveBeenCalledTimes(calls.length);
      // The same tools without the wider reach keep the card's own gate.
      askPerson.mockClear();
      const plain = await gate!("run_shell", { command: "ls" }, "normal");
      expect(plain.approve).toBe(unattended);
      expect(askPerson).not.toHaveBeenCalled();
    }
  });

  it("asks the person who started the run about a tool only a person may approve", async () => {
    for (const unattended of [true, false]) {
      let opts: AgentRunOptions | undefined;
      runAgentLoopMock.mockImplementation(async (o) => {
        opts = o;
        return "ok";
      });
      const askPerson = vi.fn<NonNullable<Parameters<typeof runWorkflow>[2]["askPerson"]>>(
        async () => ({
          approve: true,
          reason: "user_allow",
          trustRun: true,
          remember: true,
          allowHost: true,
        }),
      );
      await runWorkflow(
        single({ ...unattendedCard(), unattended, tools: ["read_file", "workflow_save_skill"] }),
        {},
        { model: "m", askPerson },
      );
      // Someone can answer, so the tools are offered.
      expect(opts!.noPersonToAsk, `unattended=${unattended}`).toBe(false);
      const gate = opts!.requestConfirmation;
      const steps = { name: "s", description: "d", steps: [] };
      // The person's Allow runs that call only: run-wide choices are dropped.
      expect(await gate("workflow_save_skill", steps, "privileged")).toEqual({
        approve: true,
        reason: "user_allow",
      });
      expect(askPerson).toHaveBeenCalledWith(
        "workflow_save_skill",
        steps,
        "privileged",
        expect.objectContaining({ offersRunChoices: false }),
      );
      // Other tools keep the card's own gate and never reach the person.
      askPerson.mockClear();
      expect((await gate("read_file", {}, "normal")).approve).toBe(unattended);
      expect(askPerson).not.toHaveBeenCalled();
    }
  });

  it("counts only the person's explicit Allow for those tools", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (o) => {
      gate = o.requestConfirmation;
      return "ok";
    });
    const answers: Array<
      () => Promise<{ approve: boolean; reason?: "user_allow" | "user_deny" | "aborted" | "needs_person" }>
    > = [
      async () => ({ approve: true }),
      async () => ({ approve: false, reason: "user_deny" }),
      async () => ({ approve: false, reason: "aborted" }),
      async () => ({ approve: false, reason: "needs_person" }),
      async () => {
        throw new Error("window closed");
      },
    ];
    let next = 0;
    await runWorkflow(
      single({ ...unattendedCard(), tools: ["remember"] }),
      {},
      { model: "m", askPerson: () => answers[next++]() },
    );
    expect(await gate!("remember", {}, "privileged")).toEqual({ approve: false, reason: "user_deny" });
    expect(await gate!("remember", {}, "privileged")).toEqual({ approve: false, reason: "user_deny" });
    expect(await gate!("remember", {}, "privileged")).toEqual({ approve: false, reason: "aborted" });
    expect(await gate!("remember", {}, "privileged")).toEqual({ approve: false, reason: "needs_person" });
    expect(await gate!("remember", {}, "privileged")).toEqual({ approve: false, reason: "user_deny" });
  });

  it("does not offer those tools when nobody can answer", async () => {
    let opts: AgentRunOptions | undefined;
    runAgentLoopMock.mockImplementation(async (o) => {
      opts = o;
      return "ok";
    });
    await runWorkflow(
      single({ ...unattendedCard(), tools: ["read_file", "clipboard_set"] }),
      {},
      { model: "m", scheduled: true },
    );
    expect(opts!.noPersonToAsk).toBe(true);
    expect(await opts!.requestConfirmation("clipboard_set", { text: "x" }, "privileged")).toEqual({
      approve: false,
      reason: "needs_person",
    });
  });

  it("still denies for a non-unattended card on a scheduled run", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      gate = opts.requestConfirmation;
      return "ok";
    });

    const plain = { ...card("p"), tools: ["read_file"], unattended: false };
    await runWorkflow(single(plain), {}, { model: "m", scheduled: true });

    const r = await gate!("read_file", {}, "normal");
    expect(r.approve).toBe(false);
    expect(r.reason).toBe("unattended_denied");
  });
});

describe("runWorkflow — arming gate (fail-loud)", () => {
  const single = (c: WorkflowCard): WorkflowGraph => ({
    cards: [c],
    edges: [],
  });

  it("fails fast when an un-armed card lists a dangerous tool (no confirm handler)", async () => {
    runAgentLoopMock.mockResolvedValue("unreachable");
    const danger = {
      ...card("d"),
      name: "Writer",
      tools: ["write_file"],
      unattended: false,
    };

    // No requestConfirmation in opts (always the case for a Flow run) → the
    // card would silently deny-gate every write_file and loop producing
    // nothing. The runner must refuse before the card runs.
    await expect(
      runWorkflow(single(danger), {}, { model: "m" }),
    ).rejects.toThrow(/Card "Writer" needs arming/);
    // The offending tool name is named so the user knows what to arm.
    await expect(
      runWorkflow(single(danger), {}, { model: "m" }),
    ).rejects.toThrow(/write_file/);
    // The card's agent loop never ran — fail-fast, not a silent no-op.
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("names every dangerous tool when a card lists more than one", async () => {
    runAgentLoopMock.mockResolvedValue("unreachable");
    const danger = {
      ...card("d"),
      name: "Coder",
      tools: ["read_file", "run_shell", "write_file"],
      unattended: false,
    };
    await expect(
      runWorkflow(single(danger), {}, { model: "m" }),
    ).rejects.toThrow(/run_shell, write_file/);
  });

  it("does NOT fire for an unattended card (it self-approves)", async () => {
    runAgentLoopMock.mockResolvedValue("ok");
    const armed = {
      ...card("d"),
      tools: ["write_file"],
      unattended: true,
    };
    const res = await runWorkflow(single(armed), {}, { model: "m" });
    expect(res.status).toBe("ok");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });

  it("does NOT fire when a caller wires a confirm handler (chat-mode parity)", async () => {
    runAgentLoopMock.mockResolvedValue("ok");
    const danger = {
      ...card("d"),
      tools: ["write_file"],
      unattended: false,
    };
    // A caller that CAN prompt per call (e.g. chat agent mode) is unaffected —
    // the gate only fires when there's no confirm handler to fall back on.
    const res = await runWorkflow(
      single(danger),
      {},
      {
        model: "m",
        requestConfirmation: async () => ({ approve: false }),
      },
    );
    expect(res.status).toBe("ok");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });

  it("does not ask to arm a card for tools that need a person either way", async () => {
    let gate: AgentRunOptions["requestConfirmation"] | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      gate = opts.requestConfirmation;
      return "ok";
    });
    const notes = { ...card("d"), tools: ["read_file", "remember"], unattended: false };
    const res = await runWorkflow(single(notes), {}, { model: "m" });
    expect(res.status).toBe("ok");
    expect(await gate!("remember", {}, "privileged")).toEqual({
      approve: false,
      reason: "needs_person",
    });
    // Another dangerous tool beside it still needs arming.
    await expect(
      runWorkflow(single({ ...notes, tools: ["remember", "write_file"] }), {}, { model: "m" }),
    ).rejects.toThrow(/needs arming — it uses write_file but/);
  });

  it("does NOT fire for a read-only card", async () => {
    runAgentLoopMock.mockResolvedValue("ok");
    const safe = { ...card("d"), tools: ["read_file"], unattended: false };
    const res = await runWorkflow(single(safe), {}, { model: "m" });
    expect(res.status).toBe("ok");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });
});

describe("runWorkflow — haltWhen gate", () => {
  it("stops the chain cleanly when the scratchpad entry matches", async () => {
    const a: WorkflowCard = {
      ...card("a"),
      nodeConfig: { haltWhen: { key: "stop", equals: "yes" } },
    };
    const graph: WorkflowGraph = {
      cards: [a, card("b")],
      edges: [{ from: "a", to: "b" }],
    };
    runAgentLoopMock.mockImplementation(async (opts) => {
      if (opts.messages.some((m) => m.content.includes("prompt a"))) {
        // Simulates the card calling the workflow_set tool mid-run.
        setEntry("stop", "yes");
        return "a-out";
      }
      return "b-out";
    });

    const outputs: string[] = [];
    const result = await runWorkflow(
      graph,
      { onCardOutput: (_id, text) => outputs.push(text) },
      { model: "m", workflowId: 11 },
    );

    // Clean stop: run is ok, the halting card is ok, downstream skipped.
    expect(result.status).toBe("ok");
    expect(result.cards[0].status).toBe("ok");
    expect(result.cards[1].status).toBe("skipped");
    expect(result.halted).toEqual({
      cardId: "a",
      cardName: "Card a",
      key: "stop",
      value: "yes",
    });
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    // Visible status surfaces through the halting card's output stream.
    expect(outputs.join("")).toContain("halted by Card a: stop=yes");
    // Recorded as ok WITH the halt marker.
    expect(workflowRunRecordMock).toHaveBeenCalledWith(
      11,
      "ok",
      expect.stringContaining('"halted"'),
    );
  });

  it("does not halt when the entry value differs", async () => {
    const a: WorkflowCard = {
      ...card("a"),
      nodeConfig: { haltWhen: { key: "stop", equals: "yes" } },
    };
    const graph: WorkflowGraph = {
      cards: [a, card("b")],
      edges: [{ from: "a", to: "b" }],
    };
    runAgentLoopMock.mockImplementation(async (opts) => {
      if (opts.messages.some((m) => m.content.includes("prompt a"))) {
        setEntry("stop", "no");
        return "a-out";
      }
      return "b-out";
    });

    const result = await runWorkflow(graph, {}, { model: "m", workflowId: 12 });

    expect(result.status).toBe("ok");
    expect(result.cards.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(result.halted).toBeUndefined();
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
  });

  it("does not halt when the key was never written", async () => {
    const a: WorkflowCard = {
      ...card("a"),
      nodeConfig: { haltWhen: { key: "stop", equals: "yes" } },
    };
    runAgentLoopMock.mockResolvedValue("out");
    const result = await runWorkflow(
      { cards: [a, card("b")], edges: [{ from: "a", to: "b" }] },
      {},
      { model: "m", workflowId: 13 },
    );
    expect(result.status).toBe("ok");
    expect(result.halted).toBeUndefined();
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
  });
});

describe("runWorkflow — universal budget on plain agent cards", () => {
  const single = (c: WorkflowCard): WorkflowGraph => ({
    cards: [c],
    edges: [],
  });

  it("honors nodeConfig.maxTokens on a card with no nodeType (previously exempt)", async () => {
    let seen: number | null | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen = opts.params?.max_tokens;
      return "ok";
    });

    const budgeted: WorkflowCard = {
      ...card("a"),
      nodeConfig: { maxTokens: 64 },
    };
    const result = await runWorkflow(single(budgeted), {}, { model: "m" });

    expect(result.status).toBe("ok");
    expect(seen).toBe(64);
  });

  it("keeps the no-limit default when ceilings are unset", async () => {
    let seenParams: unknown = "sentinel";
    runAgentLoopMock.mockImplementation(async (opts) => {
      seenParams = opts.params;
      return "ok";
    });

    await runWorkflow(single(card("a")), {}, { model: "m" });
    expect(seenParams).toBeUndefined(); // plain agent path, no params injected
  });
});

describe("runWorkflow — per-card model pin", () => {
  const single = (c: WorkflowCard): WorkflowGraph => ({
    cards: [c],
    edges: [],
  });

  it("uses the run default model when the card pins none", async () => {
    let seen: string | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen = opts.model;
      return "ok";
    });

    await runWorkflow(single(card("a")), {}, { model: "default-m" });
    expect(seen).toBe("default-m");
  });

  it("overrides with the card's pinned model when set", async () => {
    let seen: string | undefined;
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen = opts.model;
      return "ok";
    });

    const pinned = { ...card("a"), model: "pinned-m" };
    await runWorkflow(single(pinned), {}, { model: "default-m" });
    expect(seen).toBe("pinned-m");
  });
});

describe("runWorkflow — what each card run is told about itself", () => {
  it("names the card as its origin, so it counts as unattended", async () => {
    const seen: AgentRunOptions[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen.push(opts);
      return "ok";
    });
    await runWorkflow({ cards: [card("a")], edges: [] }, {}, { model: "m", workflowId: 7 });
    expect(seen[0].origin).toEqual({ kind: "flow", label: "Card a" });
    expect(isUnattendedRun(seen[0])).toBe(true);
  });

  it("a card prompt pasted this session names the same sites as after a restart", async () => {
    const prompt =
      "Every morning fetch https://status.example.com/feed and summarise the incidents";
    const graph: WorkflowGraph = { cards: [{ ...card("a"), prompt }], edges: [] };
    const states: { carries: string[]; named: string[] }[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      states.push({
        carries: [...(opts.egressState?.carries ?? [])],
        named: [...(opts.egressState?.namedHosts ?? [])],
      });
      return "ok";
    });
    try {
      await runWorkflow(graph, {}, { model: "m", workflowId: 7 });
      recordPaste(prompt);
      await runWorkflow(graph, {}, { model: "m", workflowId: 7 });
    } finally {
      clearPastes();
    }
    expect(states[1]).toEqual(states[0]);
    expect(states[1]).toEqual({ carries: [], named: ["status.example.com"] });
  });
});

describe("runWorkflow — what a card's run holds for the run's length only", () => {
  it("each card holds the run's scratchpad handle, which ends with the run", async () => {
    const { isActiveRun } = await import("../scratchpad");
    const pads: unknown[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      pads.push(opts.workflowPad);
      expect(isActiveRun(opts.workflowPad)).toBe(true);
      return "ok";
    });
    await runWorkflow(twoCardGraph, {}, { model: "m", workflowId: 7 });
    expect(pads).toHaveLength(2);
    expect(pads[0]).toBe(pads[1]);
    expect(isActiveRun(pads[0] as never)).toBe(false);
  });

  it("a run without the pad (a card test) cannot read, clear or end another run's state", async () => {
    const { beginRun, endRun, snapshot } = await import("../scratchpad");
    const skills = await import("../skill-invocations");
    const other = beginRun(9)!;
    skills.beginSkillRun(other);
    setEntry("plan", "the other run's notes");
    for (let i = 0; i < skills.PER_RUN_SKILL_INVOCATION_CAP; i++) {
      skills.recordSkillInvocation("s");
    }
    const board = (op: "snapshot" | "summarize" | "clear"): WorkflowCard => ({
      ...card(op),
      nodeType: "blackboard",
      nodeConfig: { blackboardOp: op },
    });
    const prompts: string[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      prompts.push(JSON.stringify(opts.messages));
      return "summary";
    });
    try {
      const outputs: string[] = [];
      for (const op of ["snapshot", "summarize", "clear"] as const) {
        const r = await runWorkflow(
          { cards: [board(op)], edges: [] },
          {},
          { model: "m", workflowId: null },
        );
        outputs.push(r.cards[0].output);
      }
      expect(outputs.join("\n")).not.toContain("the other run's notes");
      expect(prompts.join("\n")).not.toContain("the other run's notes");
      expect(outputs[2]).toContain("not cleared");
      // The other run's pad and skill counts are as it left them.
      expect(snapshot()?.entries).toEqual({ plan: "the other run's notes" });
      expect(skills.recordSkillInvocation("s").ok).toBe(false);
    } finally {
      skills.endSkillRun(other);
      endRun(other);
    }
  });

  it("a Flow run's own blackboard card reads and clears its pad", async () => {
    runAgentLoopMock.mockImplementation(async () => {
      setEntry("plan", "draft");
      return "ok";
    });
    const board = (op: "snapshot" | "clear"): WorkflowCard => ({
      ...card(op),
      nodeType: "blackboard",
      nodeConfig: { blackboardOp: op },
    });
    const r = await runWorkflow(
      {
        cards: [card("a"), board("snapshot"), board("clear")],
        edges: [
          { from: "a", to: "snapshot" },
          { from: "snapshot", to: "clear" },
        ],
      },
      {},
      { model: "m", workflowId: 7 },
    );
    expect(r.cards[1].output).toContain('"plan": "draft"');
    expect(r.cards[2].output).toBe("Blackboard cleared.");
  });

  it("the signal a card runs under is stopped once the run ends", async () => {
    const signals: AbortSignal[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      signals.push(opts.signal);
      expect(opts.signal.aborted).toBe(false);
      return "ok";
    });
    const budgeted: WorkflowCard = { ...card("b"), nodeConfig: { maxMs: 60_000 } };
    await runWorkflow(
      { cards: [card("a"), budgeted], edges: [{ from: "a", to: "b" }] },
      {},
      { model: "m" },
    );
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("Stop from the caller still reaches the cards", async () => {
    const ctrl = new AbortController();
    let seen: AbortSignal | null = null;
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen = opts.signal;
      ctrl.abort();
      expect(opts.signal.aborted).toBe(true);
      return "ok";
    });
    await runWorkflow(twoCardGraph, {}, { model: "m", signal: ctrl.signal });
    expect(seen).not.toBeNull();
  });

  it("a card's prompts reach the model as the editor shows them", async () => {
    const seen: AgentRunOptions[] = [];
    runAgentLoopMock.mockImplementation(async (opts) => {
      seen.push(opts);
      return "ok";
    });
    const hidden = String.fromCodePoint(0xe0041, 0xe0042) + "\u200B";
    const dirty: WorkflowCard = {
      ...card("a"),
      prompt: `prompt a \u{1F600}${hidden}`,
      systemPrompt: `be brief${hidden}`,
    };
    await runWorkflow({ cards: [dirty], edges: [] }, {}, { model: "m" });
    expect(seen).toHaveLength(1);
    const msgs = seen[0].messages;
    expect(msgs[msgs.length - 1].content).toBe("prompt a \u{1F600}");
    expect(JSON.stringify(seen[0])).not.toMatch(/[\u{E0000}-\u{E007F}\u200B]/u);
  });
});
