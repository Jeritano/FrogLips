// How a run goes from turn to turn: Stop in the middle, what is saved, what
// the model is told and offered next, and how a run that gets nowhere ends.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", async () => (await import("./runner-world")).tauriApi());
const waits = vi.hoisted(() => [] as unknown[][]);
vi.mock("../subagent", async (original) => ({
  ...((await original()) as object),
  awaitSubagents: async (...args: unknown[]) => {
    waits.push(args.slice(0, 2));
    return JSON.stringify({ ok: true, results: [] });
  },
}));

import { YES, log, native, resetWorld, results, runScript, type Call, type Turn } from "./runner-world";
import type { CheckpointTurn } from "../../tauri-api";
import type { Message } from "../../../types";

beforeEach(() => {
  resetWorld();
  waits.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

const read = (path: string): Call => ["read_file", { path }];
const write = (path: string): Call => ["write_file", { path, content: "x" }];

const last = <T>(list: T[]): T => list[list.length - 1];
/** The messages the model was sent in request `n` (from the end if negative). */
const sent = (run: { requests: { messages: Record<string, unknown>[] }[] }, n: number) =>
  run.requests[n < 0 ? run.requests.length + n : n].messages;

describe("Stop in the middle of a turn", () => {
  const stopped = { ok: false, kind: "permission_denied" };

  it("answers every call of the turn, runs nothing more and saves what there is", async () => {
    const stop = new AbortController();
    const saved: CheckpointTurn[][] = [];
    native.agentWriteFile = async () => {
      stop.abort();
      return { ok: true };
    };
    const metricsRows = vi.fn(async () => undefined);
    native.agentSessionMetricsRecord = metricsRows;
    const run = await runScript([[write("/p/a"), write("/p/b"), write("/p/c")]], {
      signal: stop.signal,
      onCheckpoint: (t) => saved.push(t),
    });
    expect(run.answer).toBeNull();
    expect(run.requests).toHaveLength(1);
    expect(log).toEqual([
      "ask write_file",
      "agentWriteFile",
      "audit write_file user_allowed denied aborted",
      "audit write_file denied denied aborted",
      "audit write_file denied denied aborted",
    ]);
    expect(run.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
    expect(results(run)[0]).toMatchObject({ ok: false, kind: "aborted" });
    expect(results(run)[1]).toMatchObject(stopped);
    expect(saved).toHaveLength(1);
    expect(saved[0].map((t) => t.role)).toEqual(["assistant", "tool", "tool", "tool"]);
    expect(metricsRows).toHaveBeenCalledTimes(1);
  });

  it("while a person is asked: the call does not run, whatever they answer", async () => {
    const stop = new AbortController();
    const run = await runScript([[write("/p/a"), read("/p/b")]], {
      signal: stop.signal,
      answer: async () => {
        stop.abort();
        return YES;
      },
    });
    expect(run.answer).toBeNull();
    expect(log).toEqual([
      "ask write_file",
      "audit write_file denied denied aborted",
      "audit read_file denied denied aborted",
    ]);
    expect(results(run)).toMatchObject([stopped, stopped]);
  });

  it("while a call is being checked without a question: it does not run either", async () => {
    const stop = new AbortController();
    native.agentShellReadsOnly = async () => {
      stop.abort();
      return true;
    };
    const run = await runScript([[["run_shell", { command: "ls | wc -l" }], read("/p/b")]], {
      signal: stop.signal,
    });
    expect(run.answer).toBeNull();
    expect(log).toEqual([
      "agentClassifyShell",
      "agentShellReadsOnly",
      "audit run_shell denied denied aborted",
      "audit read_file denied denied aborted",
    ]);
    expect(results(run)).toMatchObject([stopped, stopped]);
  });

  it("while the model writes: no message is added", async () => {
    const stop = new AbortController();
    const run = await runScript([[read("/p/a")], "never shown"], {
      signal: stop.signal,
      onStatusChange: (s) => {
        // The second "thinking" is the one before the second request.
        if (s === "thinking" && log.length > 0) stop.abort();
      },
    });
    expect(run.answer).toBeNull();
    expect(last(run.messages).role).toBe("tool");
  });
});

describe("what is saved while a run goes on", () => {
  it("every fourth new turn, and the rest at the end", async () => {
    const saved: number[] = [];
    await runScript(
      ["a", "b", "c"].map((p) => [read(`/p/${p}`)]),
      { onCheckpoint: (t) => saved.push(t.length) },
    );
    expect(saved).toEqual([4, 7]);
  });

  it("a model error saves the turns so far and still counts the run", async () => {
    const saved: number[] = [];
    const rows: Record<string, unknown>[] = [];
    native.agentSessionMetricsRecord = async (row: Record<string, unknown>) => {
      rows.push(row);
    };
    await expect(
      runScript([[read("/p/a")], { status: 404 }], { onCheckpoint: (t) => saved.push(t.length) }),
    ).rejects.toThrow("404");
    expect(saved).toEqual([2]);
    expect(rows).toMatchObject([{ conversation_id: "1", iterations: 2, tool_calls: 1 }]);
  });

  it("a save that fails at the end does not lose the answer", async () => {
    const run = await runScript(["all good"], {
      onCheckpoint: () => {
        throw new Error("disk full");
      },
    });
    expect(run.answer).toBe("all good");
  });

  it("a resumed run shows the model its earlier turns once, and saves only those and the new ones", async () => {
    const before: Message[] = [
      { conversation_id: 1, role: "user", content: "hello" },
      { conversation_id: 1, role: "assistant", content: "earlier chat" },
      { conversation_id: 1, role: "user", content: "go on" },
    ];
    let first: CheckpointTurn[] = [];
    await runScript([[read("/p/a")]], { messages: before, onCheckpoint: (t) => (first = t) });
    let second: CheckpointTurn[] = [];
    const run = await runScript(["finished"], {
      messages: before,
      resumeFromTurns: first.slice(0, 2),
      onCheckpoint: (t) => (second = t),
    });
    const shown = sent(run, 0).slice(1);
    expect(shown.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "tool", "system"]);
    expect(shown[5].content).toContain("RESUMING an interrupted run");
    expect(second.map((t) => [t.turn_index, t.role])).toEqual([
      [0, "assistant"],
      [1, "tool"],
      [2, "assistant"],
    ]);
    expect(second[2].content).toBe("finished");
  });
});

describe("what the model is offered and shown next", () => {
  it("a skill that names its tools leaves only those for the rest of the run", async () => {
    native.claudeSkillGet = async (name: string) => ({
      name,
      enabled: true,
      description: "reads",
      body_md: "read things",
      source_path: "/s/reader",
      allowed_tools_json: '["Read"]',
    });
    const run = await runScript([[["load_claude_skill", { name: "reader" }]], [write("/p/a")]]);
    const offered = (n: number) => run.requests[n].tools!.map((t) => t.function.name);
    expect(offered(0)).toContain("write_file");
    expect(offered(1)).toContain("read_file");
    expect(offered(1)).not.toContain("write_file");
    expect(last(log)).toBe("audit write_file denied denied tool_not_allowed");
  });

  it("a screenshot follows the results of its turn, and only the two newest are sent", async () => {
    let n = 0;
    native.agentCuScreenshot = async () => ({ image_b64: `UE5H${n++}`, width: 1, height: 1 });
    const shot: Call = ["cu_screenshot", {}];
    const run = await runScript(
      [[shot, read("/p/a")], [shot, read("/p/b")], [shot, read("/p/c")]],
      { computerUseEnabled: true },
    );
    expect(sent(run, 1).slice(-4).map((m) => m.role)).toEqual(["assistant", "tool", "tool", "user"]);
    const pictures = sent(run, -1).filter((m) => String(m.content).startsWith("[Screenshot]"));
    expect(pictures.map((m) => m.images)).toEqual([undefined, ["UE5H1"], ["UE5H2"]]);
    // The conversation itself keeps every one.
    expect(run.messages.filter((m) => m.images?.length)).toHaveLength(3);
  });

  it("a cloud model is told which of its calls were dropped, also when the first was a repeat", async () => {
    const turn: Turn = [read("/p/a"), read("/p/b"), read("/p/c")];
    const run = await runScript([turn, turn], { model: "kimi:cloud" });
    expect(log).toEqual(["agentReadFile", "audit read_file auto ok", "audit read_file auto duplicate duplicate_call"]);
    const notes = run.messages.filter((m) => m.role === "system" && m.content.includes("Cloud-route"));
    expect(notes.map((m) => m.content)).toEqual([
      expect.stringContaining("2 additional tool call(s) you issued in the previous turn were dropped"),
      expect.stringContaining("2 additional tool call(s) you issued were dropped"),
    ]);
  });

  it("a read that fails among others is answered in its place", async () => {
    native.agentReadFile = async (path: string) => {
      if (path === "/p/b") throw new Error("gone");
      return { path, content: "x" };
    };
    const run = await runScript([[read("/p/a"), read("/p/b"), read("/p/c")]]);
    expect(results(run).map((r) => r.content ?? r.message)).toEqual(["x", "gone", "x"]);
    expect(log.slice(-3)).toEqual([
      "audit read_file auto ok",
      "audit read_file auto error tool_error",
      "audit read_file auto ok",
    ]);
  });

  it("waiting for helpers is limited to ten minutes, and never to no time at all", async () => {
    const wait = (timeout_seconds: unknown): Turn => [
      ["await_subagents", { subagent_ids: ["a"], timeout_seconds }],
    ];
    await runScript([wait(30), wait("45"), wait(0), wait(99999)]);
    expect(waits).toEqual([
      [["a"], 30_000],
      [["a"], 45_000],
      [["a"], 600_000],
      [["a"], 600_000],
    ]);
  });
});

describe("a run that gets nowhere", () => {
  const broken = (i: number): Call => ["read_file", { path: `/p/${i}` }];

  it("five failures in a row: told to stop and report; again: ended", async () => {
    native.agentReadFile = async () => {
      throw new Error("no disk");
    };
    const five = (from: number): Turn => Array.from({ length: 5 }, (_, i) => broken(from + i));
    const run = await runScript([five(0), five(5), "not reached"]);
    expect(run.requests).toHaveLength(2);
    expect(last(sent(run, 1)).content).toContain("Stuck: 5 consecutive tool failures.");
    expect(run.answer).toContain("[Stopped: no progress after 2 attempts (was stuck on 5 consecutive tool failures)");
    expect(last(run.messages)).toMatchObject({ role: "assistant", content: run.answer });
  });

  it.each([
    [1, 5],
    [6.9, 6],
  ])("a turn limit of %s is taken as %s", async (maxIterations, turns) => {
    const run = await runScript(
      Array.from({ length: 20 }, (_, i) => [broken(i)]),
      { maxIterations },
    );
    expect(run.requests).toHaveLength(turns);
    expect(run.answer).toContain(`[Agent reached its turn limit (${turns}) without finishing.`);
  });

  it("a project policy that cannot be read does not stop the run", async () => {
    native.policyLoad = async () => {
      throw new Error("no such file");
    };
    expect((await runScript([[write("/p/a")]])).answer).toBe("done");
    expect(log).toContain("agentWriteFile");
  });
});
