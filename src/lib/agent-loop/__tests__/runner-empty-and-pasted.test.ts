import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/*
 * A run whose model answers with nothing, or pastes a file into the reply
 * instead of writing it, must try again and then say so. Before, an empty
 * reply simply ended the run.
 */
const writeMock = vi.hoisted(() => vi.fn(async () => undefined));
const existsMock = vi.hoisted(() => vi.fn(async () => ({ exists: false })));
vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    agentWriteFile: writeMock,
    agentFileExists: existsMock,
    settingsGet: vi.fn(async () => ({ saved_apis: [] })),
    agentListDir: vi.fn(async () => ({ entries: ["a.txt"], truncated: false })),
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    ollamaServiceStatus: vi.fn(async () => ({ held: null, cloud_bypass: null })),
  },
}));

import { runAgentLoop } from "../runner";
import {
  DEFAULT_AGENT_CHAT_CONFIG,
  localAgentMaxTokens,
  type AgentMetrics,
  type AgentRunOptions,
} from "../types";

const text = (content: string, done_reason = "stop") => ({
  message: { content },
  done: true,
  done_reason,
});
const listDir = {
  message: {
    content: "",
    tool_calls: [{ id: "c1", function: { name: "list_dir", arguments: { path: "." } } }],
  },
  done: true,
};
const PASTED = "Here you go\n```python\na = 1\nb = 2\nc = 3\nprint(a)\n```";

function run(replies: object[], extra: Partial<AgentRunOptions> = {}) {
  const bodies: Array<{ options?: Record<string, unknown>; messages: Message[]; tools?: unknown[] }> = [];
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify(replies[i++] ?? text("extra")), {
        status: 200,
      });
    }),
  );
  let metrics: AgentMetrics | null = null;
  const onReplyCut = vi.fn();
  const opts: AgentRunOptions = {
    model: "qwen3:8b",
    messages: [
      { conversation_id: 1, role: "user", content: "hello" } as Message,
    ],
    conversationId: 1,
    workspaceRoot: null,
    origin: { kind: "chat" },
    onUpdate: () => {},
    onStatusChange: () => {},
    onMetrics: (m) => {
      metrics = m;
    },
    onReplyCut,
    requestConfirmation: async () => ({ approve: false, reason: "user_deny" }),
    signal: new AbortController().signal,
    ...extra,
  };
  return runAgentLoop(opts).then((final) => ({
    final,
    bodies,
    metrics: metrics as AgentMetrics | null,
    onReplyCut,
  }));
}
const lastNote = (b: { messages: Message[] }) =>
  b.messages[b.messages.length - 1].content;

afterEach(() => {
  vi.unstubAllGlobals();
  writeMock.mockClear();
});

describe("empty replies", () => {
  it("asks again and carries on when the next reply is good", async () => {
    const r = await run([text(""), text("All good.")]);
    expect(r.final).toBe("All good.");
    expect(lastNote(r.bodies[1])).toMatch(/reply was empty/);
  });

  it("says so in chat after three in a row", async () => {
    const r = await run([text(""), text("  \n"), text("")]);
    expect(r.bodies).toHaveLength(3);
    expect(r.final).toMatch(/3 empty replies in a row/);
    expect(r.final).toMatch(/No file was written/);
  });

  it("counts only consecutive ones", async () => {
    const r = await run([text(""), text(""), listDir, text(""), text("", "stop"), text("ok")]);
    expect(r.final).toBe("ok");
  });

  it("names the length limit when that is the cause", async () => {
    const cut = text("", "length");
    const r = await run([cut, cut, cut]);
    expect(r.bodies).toHaveLength(2);
    expect(lastNote(r.bodies[1])).toMatch(/hit the length limit/);
    expect(r.final).toMatch(/ran to its length limit without finishing/);
  });

  it("gives other callers the empty result they already handle", async () => {
    const r = await run([text(""), text(""), text("")], {
      origin: { kind: "flow", label: "card" },
    });
    expect(r.final).toBe("");
  });
});

describe("a requested file that was not written", () => {
  const ask = { requestText: "create snake.py" };
  const loose = { requestText: "build me a snake game" };
  const allow = {
    ...ask,
    requestConfirmation: vi.fn(async () => ({ approve: true })),
  };

  it("is written for the model, after the usual approval", async () => {
    allow.requestConfirmation.mockClear();
    const r = await run([text(PASTED), text("Saved.")], allow);
    expect(allow.requestConfirmation).toHaveBeenCalledOnce();
    expect(writeMock).toHaveBeenCalledExactlyOnceWith(
      "snake.py",
      "a = 1\nb = 2\nc = 3\nprint(a)\n",
    );
    expect(r.final).toBe("Saved.");
    expect(r.metrics?.mayHaveWritten).toBe(true);
  });

  it("is not written when the user denies it, nor asked for again", async () => {
    const r = await run([text(PASTED), text(PASTED), text("x")], ask);
    expect(writeMock).not.toHaveBeenCalled();
    expect(r.bodies).toHaveLength(2);
  });

  it("never replaces a file that is already there", async () => {
    existsMock.mockResolvedValue({ exists: true });
    const r = await run([text(PASTED), text(PASTED), text(PASTED)], allow);
    existsMock.mockResolvedValue({ exists: false });
    expect(lastNote(r.bodies[1])).toMatch(/Call write_file now/);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("is not written from a reply cut off at the limit", async () => {
    await run([text(PASTED, "length"), text("Sorry?")], allow);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("is asked for as plain text after two empty replies", async () => {
    const r = await run([text(""), text(""), text(PASTED), text("Saved.")], allow);
    expect(r.bodies[1].tools?.length).toBeGreaterThan(0);
    expect(r.bodies[2].tools ?? []).toHaveLength(0);
    expect(lastNote(r.bodies[2])).toMatch(/contents of snake\.py in ONE code block/);
    expect(r.bodies[3].tools?.length).toBeGreaterThan(0);
    expect(writeMock).toHaveBeenCalledOnce();
    expect(r.final).toBe("Saved.");
  });
  it("asks for the write_file call, at most twice", async () => {
    const r = await run([text(PASTED), text(PASTED), text(PASTED), text("x")], loose);
    expect(r.bodies).toHaveLength(3);
    expect(lastNote(r.bodies[1])).toMatch(/NO file was written/);
    expect(r.final).toBe(PASTED);
    expect(r.metrics?.mayHaveWritten).toBeUndefined();
  });

  it("asks again when the file was only described", async () => {
    const talk = text("The game has a snake, food and a score.");
    const r = await run([talk, talk, talk, text("x")], ask);
    expect(r.bodies).toHaveLength(3);
    expect(lastNote(r.bodies[1])).toMatch(/NO file was written/);
  });

  it("is asked for as plain text when the call was made up", async () => {
    const madeUp = text("write_file('snake.py', '''a = 1''')\n\nFile written.");
    const r = await run([madeUp, text(PASTED), text("")], allow);
    expect(r.bodies[1].tools ?? []).toHaveLength(0);
    expect(writeMock).toHaveBeenCalledOnce();
    expect(r.bodies).toHaveLength(3);
    expect(r.final).toBe("Wrote snake.py.");
  });

  it("does not argue when the user denied the write", async () => {
    const write = {
      message: {
        content: "",
        tool_calls: [
          {
            id: "w1",
            function: { name: "write_file", arguments: { path: "snake.py", content: "x" } },
          },
        ],
      },
      done: true,
    };
    const requestConfirmation = vi.fn(async () => ({
      approve: false,
      reason: "user_deny" as const,
    }));
    const r = await run([write, text(PASTED), text("x")], {
      ...ask,
      requestConfirmation,
    });
    expect(requestConfirmation).toHaveBeenCalledOnce();
    expect(r.bodies).toHaveLength(2);
    expect(r.final).toBe(PASTED);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("does not tell a weak model to act after the user said no", async () => {
    const write = {
      message: {
        content: "",
        tool_calls: [
          {
            id: "w1",
            function: { name: "write_file", arguments: { path: "snake.py", content: "a" } },
          },
        ],
      },
      done: true,
    };
    const r = await run([write, text("I'll create it if you change your mind.")], {
      ...ask,
      model: "hermes3:8b",
      modelFitness: "weak",
    });
    expect(r.bodies).toHaveLength(2);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("does not take a closing line for a promise to act", async () => {
    const r = await run([text("Done. Let me know if you need anything else.")], {
      model: "hermes3:8b",
      modelFitness: "weak",
    });
    expect(r.bodies).toHaveLength(1);
  });

  it("lets a question to the user through", async () => {
    const r = await run([text("Which colours should the snake have?")], ask);
    expect(r.bodies).toHaveLength(1);
  });

  it("leaves code alone when no file was asked for", async () => {
    const r = await run([text(PASTED)], { requestText: "explain variables" });
    expect(r.bodies).toHaveLength(1);
  });

  it("leaves a flow card's code alone", async () => {
    const r = await run([text(PASTED)], { ...ask, origin: { kind: "flow" } });
    expect(r.bodies).toHaveLength(1);
  });
});

describe("reply length", () => {
  it("gives a local model room for a whole file, within its window", async () => {
    expect(localAgentMaxTokens(65_536)).toBe(8_192);
    expect(localAgentMaxTokens(12_288)).toBe(6_144);
    expect(localAgentMaxTokens(4_096)).toBe(DEFAULT_AGENT_CHAT_CONFIG.max_tokens);
    const r = await run([text("ok")], { contextTokens: 65_536 });
    expect(r.bodies[0].options?.num_predict).toBe(8_192);
  });

  it("keeps the user's own limit", async () => {
    const r = await run([text("ok")], { params: { max_tokens: 500 } });
    expect(r.bodies[0].options?.num_predict).toBe(500);
  });

  it("reports an answer that was cut off", async () => {
    const r = await run([text("half an ans", "length")]);
    expect(r.final).toBe("half an ans");
    expect(r.onReplyCut).toHaveBeenCalledOnce();
  });
});
