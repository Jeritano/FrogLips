import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

const native = vi.hoisted(() => ({
  agentReadFile: vi.fn(async () => ({ content: "x", bytes_read: 1, total_bytes: 1, truncated: false })),
}));
vi.mock("../../tauri-api", () => ({
  api: {
    ...native,
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { runAgentLoop } from "../runner";

afterEach(() => vi.unstubAllGlobals());

/** Ollama's words for a call of Muse's it could not read. */
const SAID = 'parse Glimmer call to "write_files": unfinished parameter "files"';
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const broken = () =>
  new Response(line({ message: { content: "Writing it." } }) + line({ error: SAID }), { status: 200 });
const brokenAsStatus = () =>
  new Response('{"error":"error parsing tool call: raw=\'{\', err=unexpected end"}', { status: 500 });
const reads = () =>
  new Response(
    line({ message: { content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "/p/a" } } }] } }) +
      line({ done: true }),
    { status: 200 },
  );
const says = (content: string) => () =>
  new Response(line({ message: { content } }) + line({ done: true }), { status: 200 });

async function run(replies: (() => Response)[]) {
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async () => replies[Math.min(i++, replies.length - 1)]()));
  let last: Message[] = [];
  const answer = await runAgentLoop({
    model: "test",
    messages: [{ conversation_id: 1, role: "user", content: "go" }],
    conversationId: 1,
    workspaceRoot: "/p",
    onUpdate: (m: Message[]) => (last = m),
    onStatusChange: () => {},
    onMetrics: () => {},
    requestConfirmation: async () => ({ approve: false, reason: "user_deny" }),
    signal: new AbortController().signal,
  });
  return { answer, last, asked: i };
}

describe("a tool call the model's server could not read", () => {
  it.each([
    ["in the reply", broken],
    ["as a failed request", brokenAsStatus],
  ])("%s is told to the model, which tries again", async (_where, slip) => {
    const { answer, last, asked } = await run([slip, reads, says("All done.")]);
    expect(answer).toBe("All done.");
    expect(asked).toBe(3);
    expect(native.agentReadFile).toHaveBeenCalled();
    expect(last.some((m) => m.role === "system" && m.content.includes("could not be read"))).toBe(true);
  });

  it("ends the run with the reason when it goes on", async () => {
    await expect(run([broken])).rejects.toThrow(/4 tool calls in a row.*unfinished parameter/);
  });

  it("does not hide another error in a reply", async () => {
    const failed = () => new Response(line({ error: "model runner has stopped" }), { status: 200 });
    await expect(run([failed])).rejects.toThrow("model runner has stopped");
  });
});
