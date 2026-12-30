// A message sent while the agent writes its last reply still gets an answer.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({
      context_length: null,
      vision: null,
      remote: false,
      source: "ollama",
    }),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
    settingsGet: vi.fn(async () => ({ saved_apis: [] })),
  },
}));

import type { Message } from "../../../types";
import { runAgentLoop } from "../runner";

afterEach(() => vi.unstubAllGlobals());

function run(
  replies: string[],
  queue: string[],
  messages: number,
  maxIterations = 10,
) {
  let sent = 0;
  let last: Message[] = [];
  const drained: (string | undefined)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const content = replies[sent++];
      // Sent by the user while this reply is being written.
      if (sent <= messages) queue.push("also check the title");
      return new Response(
        JSON.stringify({
          message: { content },
          prompt_eval_count: 1,
          eval_count: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );
  return runAgentLoop({
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "read it" }],
    conversationId: 1,
    workspaceRoot: "/tmp/projx",
    maxIterations,
    onUpdate: (m) => {
      last = m;
    },
    onStatusChange: () => {},
    requestConfirmation: async () => ({ approve: false, reason: "user_deny" }),
    drainSteeringMessages: (reply) => {
      const items = queue.splice(0);
      if (items.length > 0) drained.push(reply);
      return items;
    },
    signal: new AbortController().signal,
  }).then((text) => ({
    text,
    drained,
    talk: last
      .filter((m) => m.role !== "system")
      .map((m) => [m.role, m.content]),
  }));
}

describe("steering at the end of a run", () => {
  it("goes on with a message that came in during the last reply", async () => {
    const r = await run(["First answer.", "The title is fine."], [], 1);
    expect(r.text).toBe("The title is fine.");
    expect(r.drained).toEqual(["First answer."]);
    expect(r.talk.slice(-3)).toEqual([
      ["assistant", "First answer."],
      ["user", "also check the title"],
      ["assistant", "The title is fine."],
    ]);
  });

  it("leaves the message with the caller when no step is left", async () => {
    const queue: string[] = [];
    // One new message per reply, until the 5 steps of the run (its minimum) are used up.
    const replies = Array.from(
      { length: 5 },
      (_, i) => `Answer ${i + 1}.`,
    );
    const r = await run(replies, queue, replies.length, replies.length);
    expect(r.text).toBe(replies[replies.length - 1]);
    expect(queue).toEqual(["also check the title"]);
  });
});
