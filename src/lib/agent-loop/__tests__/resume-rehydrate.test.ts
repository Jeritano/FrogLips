import { describe, expect, it } from "vitest";
import type { CheckpointTurn } from "../../tauri-api";
import type { Message } from "../../../types";
import { checkpointTurnsFrom, rehydrateCheckpointTurns } from "../runner";

/**
 * RESUME: `rehydrateCheckpointTurns` is the inverse of `checkpointTurnsFrom` —
 * it reconstructs runner `Message`s from the durable checkpoint shadow so an
 * interrupted run can continue. These cover the round-trip: a plain assistant
 * turn, an assistant-with-tool-calls JSON envelope, and a tool-result turn.
 */
describe("rehydrateCheckpointTurns", () => {
  const CONV = 7;

  it("rehydrates a plain assistant turn as text", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: "thinking out loud" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("assistant");
    expect(out[0].content).toBe("thinking out loud");
    expect(out[0].tool_calls).toBeUndefined();
    expect(out[0].conversation_id).toBe(CONV);
  });

  it("decodes the {content,tool_calls} envelope back into tool_calls", () => {
    const envelope = JSON.stringify({
      content: "let me read it",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read_file", arguments: { path: "a.txt" } },
        },
      ],
    });
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: envelope, model: "m" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].content).toBe("let me read it");
    expect(out[0].tool_calls).toHaveLength(1);
    expect(out[0].tool_calls?.[0].id).toBe("c1");
    expect(out[0].tool_calls?.[0].function.name).toBe("read_file");
    expect(out[0].model).toBe("m");
  });

  it("rehydrates a tool-result turn with its call id + name", () => {
    const turns: CheckpointTurn[] = [
      {
        turn_index: 1,
        role: "tool",
        content: '{"ok":true}',
        tool_call_id: "c1",
        tool_name: "read_file",
      },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].role).toBe("tool");
    expect(out[0].tool_call_id).toBe("c1");
    expect(out[0].tool_name).toBe("read_file");
    expect(out[0].content).toBe('{"ok":true}');
  });

  it("sorts by turn_index and ignores non-agent roles", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 2, role: "assistant", content: "second" },
      { turn_index: 0, role: "assistant", content: "first" },
      // A stray system/user turn (shouldn't be in a checkpoint, but be safe).
      { turn_index: 1, role: "user", content: "ignored" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out.map((m) => m.content)).toEqual(["first", "second"]);
  });

  it("degrades a corrupt envelope to plain text rather than throwing", () => {
    const turns: CheckpointTurn[] = [
      { turn_index: 0, role: "assistant", content: "{not valid json" },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[0].content).toBe("{not valid json");
    expect(out[0].tool_calls).toBeUndefined();
  });

  it("a round-trip pair survives stripUnpairedToolCalls (paired)", () => {
    // An assistant call + its matching tool result is a healthy pair.
    const turns: CheckpointTurn[] = [
      {
        turn_index: 0,
        role: "assistant",
        content: JSON.stringify({
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "read_file", arguments: {} },
            },
          ],
        }),
      },
      {
        turn_index: 1,
        role: "tool",
        content: '{"ok":true}',
        tool_call_id: "c1",
        tool_name: "read_file",
      },
    ];
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out).toHaveLength(2);
    expect(out[0].tool_calls?.[0].id).toBe(out[1].tool_call_id);
  });
});

describe("checkpointed ask_user answers", () => {
  const CONV = 3;
  // Built at run time so no credential-shaped literal sits in the source.
  const KEY = ["sk", "proj", "A1b2C3d4E5f6G7h8J9k0L1m2"].join("-");

  function answerTurn(id: string, answer: string): Message[] {
    return [
      {
        conversation_id: CONV,
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id,
            type: "function",
            function: { name: "ask_user", arguments: { question: "Which?" } },
          },
        ],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, answer }),
        tool_call_id: id,
        tool_name: "ask_user",
      },
    ];
  }

  it("stores a key-like answer masked", () => {
    const turns = checkpointTurnsFrom(answerTurn("q1", `use ${KEY}`));
    const tool = turns.find((t) => t.role === "tool")!;
    expect(tool.content).not.toContain(KEY);
    const body = JSON.parse(tool.content);
    expect(body.withheld).toBe(true);
    expect(typeof body.held_ref).toBe("string");
  });

  it("gives the real answer back on a resume in the same session", () => {
    const msgs = answerTurn("q2", KEY);
    const turns = checkpointTurnsFrom(msgs);
    // Re-checkpointing the same turn keeps the same masked row.
    expect(checkpointTurnsFrom(msgs)).toEqual(turns);
    const out = rehydrateCheckpointTurns(turns, CONV);
    const tool = out.find((m) => m.role === "tool")!;
    expect(JSON.parse(tool.content).answer).toBe(KEY);
  });

  it("keeps the masked copy when the held answer is not for this call", () => {
    const turns = checkpointTurnsFrom(answerTurn("q3", KEY));
    const moved = turns.map((t) =>
      t.role === "tool" ? { ...t, tool_call_id: "other" } : t,
    );
    const tool = rehydrateCheckpointTurns(moved, CONV).find(
      (m) => m.role === "tool",
    )!;
    expect(tool.content).not.toContain(KEY);
    expect(JSON.parse(tool.content).withheld).toBe(true);
  });

  it("keeps the masked copy after a restart", () => {
    const masked = JSON.stringify({
      ok: true,
      answer: "<withheld>",
      withheld: true,
      held_ref: "held-000000000000000000000000",
    });
    const tool = rehydrateCheckpointTurns(
      [
        {
          turn_index: 1,
          role: "tool",
          content: masked,
          tool_call_id: "q4",
          tool_name: "ask_user",
        },
      ],
      CONV,
    )[0];
    expect(tool.content).toBe(masked);
  });

  it("stores an ordinary answer as typed", () => {
    const turns = checkpointTurnsFrom(answerTurn("q5", "the blue one, please"));
    const tool = turns.find((t) => t.role === "tool")!;
    expect(JSON.parse(tool.content)).toEqual({
      ok: true,
      answer: "the blue one, please",
    });
  });

  it("leaves other tools' results alone", () => {
    const turns = checkpointTurnsFrom([
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, content: KEY }),
        tool_call_id: "r1",
        tool_name: "read_file",
      },
    ]);
    expect(turns[0].content).toContain(KEY);
  });

  function usedLater(id: string, answer: string, secret: string): Message[] {
    return [
      ...answerTurn(id, answer),
      {
        conversation_id: CONV,
        role: "assistant",
        content: `Using ${secret} now.`,
        tool_calls: [
          {
            id: `${id}-use`,
            type: "function",
            function: {
              name: "http_request",
              arguments: JSON.stringify({
                url: "https://api.example/x",
                headers: { Authorization: `Bearer ${secret}` },
              }),
            },
          },
          {
            id: `${id}-env`,
            type: "function",
            function: { name: "run_shell", arguments: { command: `export T=${secret}` } },
          },
        ],
      },
      {
        conversation_id: CONV,
        role: "tool",
        content: JSON.stringify({ ok: true, stdout: `token=${secret}` }),
        tool_call_id: `${id}-env`,
        tool_name: "run_shell",
      },
    ];
  }

  it("hides the answer where a later call or result repeats it", () => {
    const turns = checkpointTurnsFrom(usedLater("q6", `the key is ${KEY}`, KEY));
    for (const t of turns) expect(t.content).not.toContain(KEY);
    // The stored envelope stays valid and readable.
    const env = JSON.parse(turns[2].content);
    expect(JSON.parse(env.tool_calls[0].function.arguments).url).toBe("https://api.example/x");
  });

  it("puts the answer back into later turns on a resume in the same session", () => {
    const msgs = usedLater("q7", KEY, KEY);
    const out = rehydrateCheckpointTurns(checkpointTurnsFrom(msgs), CONV);
    const asst = out[2];
    expect(asst.content).toBe(`Using ${KEY} now.`);
    expect(asst.tool_calls).toEqual(msgs[2].tool_calls);
    expect(out[3].content).toBe(msgs[3].content);
  });

  it("hides a secret holding quote characters in JSON-encoded arguments", () => {
    const secret = 'pa"ss\\w0rd-9f8e7d6c5b4a';
    const msgs = usedLater("q8", `password: ${secret}`, secret);
    const turns = checkpointTurnsFrom(msgs);
    for (const t of turns) {
      expect(t.content).not.toContain(secret);
      expect(t.content).not.toContain(JSON.stringify(secret).slice(1, -1));
    }
    const out = rehydrateCheckpointTurns(turns, CONV);
    expect(out[2].tool_calls).toEqual(msgs[2].tool_calls);
  });

  it("leaves later turns alone when the answer was ordinary", () => {
    const msgs = usedLater("q9", "the blue one, please", "blue");
    const turns = checkpointTurnsFrom(msgs);
    expect(turns[2].content).toContain("Bearer blue");
  });
});
