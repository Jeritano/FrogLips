import { describe, expect, it } from "vitest";
import type { WorkflowCard } from "../../../types";
import {
  applyRunAnswers,
  cardsForThisRun,
  nothingToAsk,
  questionsBeforeRun,
} from "../pre-run";
import { FlowBlockedError } from "../review";

const presets = [
  { id: "reader", name: "Reader", description: "", allowedTools: ["read_file"] },
] as never;

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: id,
    preset: "reader",
    prompt: "p",
    tools: [],
    schedule: null,
    backend: null,
    x: 0,
    y: 0,
    ...over,
  };
}

const here = { workspace_root: "/proj", unavailable: null };

describe("questions before a manual run", () => {
  it("stops before asking anything while the folder is not available", () => {
    const auto = card("a", { unattended: true });
    expect(() =>
      questionsBeforeRun(
        [auto],
        { workspace_root: null, unavailable: "/Volumes/Work/proj" },
        presets,
      ),
    ).toThrow(FlowBlockedError);
    expect(() =>
      questionsBeforeRun(
        [auto],
        { workspace_root: null, unavailable: "/Volumes/Work/proj" },
        presets,
      ),
    ).toThrow(/Volumes\/Work\/proj is not available/);
  });

  it("asks about the folder and about every card with web tools", () => {
    const reader = card("r");
    const auto = card("a", { unattended: true });
    const fetcher = card("f", { tools: ["web_fetch"] });
    const decided = card("d", { tools: ["web_fetch"], egressAck: false });
    const q = questionsBeforeRun([reader, auto, fetcher, decided], here, presets);
    expect(q.folder.map((c) => c.id)).toEqual(["a"]);
    expect(q.web).toEqual([{ card: fetcher, local: true }]);
    expect(questionsBeforeRun([fetcher], here, presets).web).toEqual([
      { card: fetcher, local: false },
    ]);

    const answered = applyRunAnswers([reader, auto, fetcher], q, true);
    expect(answered[0]).toBe(reader);
    expect(answered[1].armedWorkspace).toBe("/proj");
    expect(answered[2].egressAck).toBe(true);
    expect(q.direct).toEqual([]);
  });

  it("asks before an auto-approved card with shell commands or MCP tools may reach any site", () => {
    const shell = card("s", {
      tools: ["run_shell", "web_fetch"],
      unattended: true,
      armedWorkspace: "/proj",
      egressAck: false,
    });
    const mcp = card("m", {
      tools: ["mcp__files__read"],
      unattended: true,
      armedWorkspace: "/proj",
    });
    const allowed = card("ok", {
      tools: ["run_shell"],
      unattended: true,
      armedWorkspace: "/proj",
      egressAck: true,
    });
    // Not armed: approving arms it for the one run, so the same question holds.
    const asks = card("asks", { tools: ["run_shell"], armedWorkspace: "/proj" });
    const q = questionsBeforeRun([shell, mcp, allowed, asks], here, presets);
    expect(q.direct.map((c) => c.id)).toEqual(["s", "m", "asks"]);
    // Its site choice is this question, not the web one.
    expect(q.web).toEqual([]);
    const answered = applyRunAnswers([shell, mcp, allowed, asks], q, false);
    expect(answered.map((c) => c.egressAck)).toEqual([true, true, true, undefined]);
    const again = questionsBeforeRun(answered, here, presets);
    expect(again.arm.map((a) => a.card.id)).toEqual(["asks"]);
    expect(nothingToAsk(questionsBeforeRun(answered.slice(0, 3), here, presets))).toBe(true);
  });
});

describe("approvals for one run", () => {
  it("offers the tools of a card that is not armed, and saves none of it", () => {
    const writer = card("w", { tools: ["write_file"] });
    const shell = card("s", { tools: ["run_shell"] });
    const q = questionsBeforeRun([card("r"), writer, shell], here, presets);
    expect(q.arm).toEqual([
      { card: writer, tools: ["write_file"] },
      { card: shell, tools: ["run_shell"] },
    ]);
    expect(q.direct.map((c) => c.id)).toEqual(["s"]);
    expect(nothingToAsk(q)).toBe(false);

    const saved = applyRunAnswers([card("r"), writer, shell], q, false);
    expect(saved[1]).toBe(writer);
    expect(saved[2]).toBe(shell);

    const run = cardsForThisRun(saved, q, "");
    expect(run[0].unattended).toBeUndefined();
    expect(run[1]).toMatchObject({ unattended: true, armedWorkspace: "/proj" });
    expect(run[2]).toMatchObject({ unattended: true, egressAck: true });
  });

  it("asks for the request a card's instructions refer to, and gives it to every card", () => {
    const first = card("a", { prompt: "Research the user's question." });
    const second = card("b");
    const q = questionsBeforeRun([first, second], here, presets);
    expect(q.request).toBe(true);
    expect(questionsBeforeRun([second], here, presets).request).toBe(false);
    const run = cardsForThisRun([first, second], q, "  Which frogs climb? ");
    for (const c of run) {
      expect(c.prompt).toMatch(/request for this run:\nWhich frogs climb\?$/);
    }
    expect(cardsForThisRun([first], q, " ")[0]).toBe(first);
  });
});
