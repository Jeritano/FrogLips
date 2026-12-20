import { describe, expect, it } from "vitest";
import type { WorkflowCard } from "../../../types";
import { applyRunAnswers, questionsBeforeRun } from "../pre-run";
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
  });
});
