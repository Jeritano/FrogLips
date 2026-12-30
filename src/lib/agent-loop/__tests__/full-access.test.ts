import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * Full access: with it on, nothing asks but deleting for good, sending
 * something out, spending money, and pressing buttons in other apps. With it
 * off, only reading and searching run without asking.
 */

const native = vi.hoisted(() => ({
  agentRunShell: vi.fn(async (..._a: unknown[]) => ({ stdout: "", stderr: "", exit_code: 0 })),
  agentRunCode: vi.fn(async (..._a: unknown[]) => ({ stdout: "", stderr: "", exit_code: 0 })),
  agentWriteFile: vi.fn(async (p: string, ..._rest: unknown[]) => p),
  agentWebFetch: vi.fn(async (url: string, ..._rest: unknown[]) => ({ url, status: 200, body: "x" })),
  agentHttpRequest: vi.fn(async (..._a: unknown[]) => ({ status: 200, body: "" })),
  agentDeletePath: vi.fn(async (..._a: unknown[]) => ({ path: "/p/a", was_dir: false, undo: false })),
  agentFullAccessStop: vi.fn(async (_k: string, text: string): Promise<string | null> =>
    /^rm /.test(text) ? "delete" : null,
  ),
  agentShellReadsOnly: vi.fn(async (c: string) => /^ls \| /.test(c)),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ...native,
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "privileged"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { fullAccessOn, fullAccessStop } from "../full-access";
import { runAgentLoop } from "../runner";
import type { AgentRunOptions, ConfirmContext } from "../types";

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => Object.values(native).forEach((m) => m.mockClear()));

type Call = [string, Record<string, unknown>];

async function run(calls: Call[], options: Partial<AgentRunOptions> = {}) {
  const responses = [
    ...calls.map(([name, args], i) => ({
      message: {
        content: "",
        tool_calls: [{ id: `c${i}`, type: "function", function: { name, arguments: args } }],
      },
    })),
    { message: { content: "done" } },
  ];
  let i = 0;
  const bodies: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          ...responses[Math.min(i++, responses.length - 1)],
          prompt_eval_count: 1,
          eval_count: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );
  const asked: { tool: string; context?: ConfirmContext }[] = [];
  let last: Message[] = [];
  await runAgentLoop({
    model: "test",
    messages: [{ conversation_id: 1, role: "user", content: "go" }],
    conversationId: 1,
    workspaceRoot: "/p",
    onUpdate: (m: Message[]) => (last = m),
    onStatusChange: () => {},
    onMetrics: () => {},
    requestConfirmation: async (tool, _args, _risk, context) => {
      asked.push({ tool, context });
      return { approve: true, reason: "user_allow" };
    },
    signal: new AbortController().signal,
    ...options,
  });
  return { asked, last, bodies };
}

const WORK: Call[] = [
  ["write_file", { path: "/p/a.ts", content: "a" }],
  ["write_file", { path: "/p/.env", content: "A=1" }],
  ["run_shell", { command: "npm install && npm test" }],
  ["run_shell", { command: "node app.js", use_ollama: true, use_mac: true }],
  ["run_code", { language: "python", code: "print(1)" }],
  ["web_fetch", { url: "https://docs.example.com/page" }],
  ["web_fetch", { url: "http://localhost:3000/" }],
  ["delete_path", { path: "/p/a.ts" }],
];

describe("Full access on", () => {
  const on = { fullAccess: () => true };

  it("does a whole job without asking", async () => {
    const { asked, bodies } = await run(WORK, on);
    expect(asked).toEqual([]);
    expect(native.agentRunShell).toHaveBeenCalledTimes(2);
    expect(native.agentRunShell.mock.calls[1][1]).toMatchObject({
      asked: true,
      use_ollama: true,
      use_mac: true,
    });
    expect(native.agentWriteFile.mock.calls[1][2]).toBe(true);
    expect(native.agentWebFetch).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toContain("FULL ACCESS");
  });

  it("deletes to the Trash", async () => {
    await run([["delete_path", { path: "/p/a.ts" }]], on);
    expect(native.agentDeletePath).toHaveBeenCalledWith("/p/a.ts", undefined, true);
  });

  it("still asks before deleting for good and sending, and says why", async () => {
    const { asked } = await run(
      [
        ["run_shell", { command: "rm -rf build" }],
        ["run_shell", { command: "rm -rf build" }],
        ["http_request", { url: "https://example.com/in", method: "POST", body: "x" }],
      ],
      on,
    );
    expect(asked.map((a) => [a.tool, a.context?.fullAccessStop])).toEqual([
      ["run_shell", "delete"],
      ["http_request", "message"],
    ]);
    expect(native.agentHttpRequest).toHaveBeenCalledTimes(1);
  });

  it("first points a deleting command to the Trash", async () => {
    const { asked, last } = await run(
      [
        ["run_shell", { command: "rm -f data.json" }],
        ["delete_path", { path: "/p/data.json" }],
      ],
      on,
    );
    expect(asked).toEqual([]);
    expect(native.agentRunShell).not.toHaveBeenCalled();
    expect(native.agentDeletePath).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(last)).toContain("deletes_for_good");
  });

  it("asks when the check fails", async () => {
    native.agentFullAccessStop.mockRejectedValueOnce(new Error("gone"));
    const { asked } = await run([["run_shell", { command: "npm test" }]], on);
    expect(asked[0].context?.fullAccessStop).toBe("unknown");
  });

  it("stops at once when it is switched off during a run", async () => {
    const { asked } = await run(
      [
        ["write_file", { path: "/p/a.ts", content: "a" }],
        ["write_file", { path: "/p/b.ts", content: "b" }],
      ],
      { fullAccess: () => native.agentWriteFile.mock.calls.length < 1 },
    );
    expect(asked.map((a) => a.tool)).toEqual(["write_file"]);
  });

  it("does not lift a project's own deny rule", async () => {
    const { last } = await run([["write_file", { path: "/p/infra/x", content: "a" }]], {
      ...on,
      projectPolicy: { denied_write_paths: ["infra/"], source_path: "/p/.froglips/policy.json" },
    });
    expect(native.agentWriteFile).not.toHaveBeenCalled();
    expect(JSON.stringify(last)).toContain("policy_denied");
  });
});

describe("Full access off", () => {
  it("asks for the same work, and deletes the old way", async () => {
    const { asked, bodies } = await run(WORK);
    expect(asked.map((a) => a.tool)).toEqual([
      "write_file",
      "write_file",
      "run_shell",
      "run_shell",
      "run_code",
      "web_fetch",
      "web_fetch",
      "delete_path",
    ]);
    expect(native.agentDeletePath).toHaveBeenCalledWith("/p/a.ts", undefined, false);
    expect(native.agentFullAccessStop).not.toHaveBeenCalled();
    expect(bodies[0]).not.toContain("FULL ACCESS");
  });

  it("reads and searches without asking, held to reading", async () => {
    const { asked } = await run([
      ["run_shell", { command: "git status" }],
      ["run_shell", { command: "ls | head" }],
      ["run_shell", { command: "npm test" }],
    ]);
    expect(asked).toHaveLength(1);
    const options = native.agentRunShell.mock.calls.map((c) => c[1]);
    expect(options[0]).toBeUndefined();
    expect(options[1]).toMatchObject({ read_only: true });
    expect(options[1]).not.toMatchObject({ asked: true });
    expect(options[2]).toMatchObject({ asked: true });
  });
});

describe("which calls still ask", () => {
  it("judges an outside tool by the words of its name", async () => {
    for (const [name, want] of [
      ["mcp__mail__send_email", "message"],
      ["mcp__mail__createReplyAll", "message"],
      ["mcp__shop__place_order", "money"],
      ["mcp__db__delete_rows", "delete"],
      ["mcp__mail__list_messages", null],
      ["mcp__shop__get_order", null],
      ["mcp__fs__write_file", null],
    ] as const) {
      expect(await fullAccessStop(name, {}), name).toBe(want);
    }
    expect(await fullAccessStop("mcp__db__run_sql", { sql: "DROP TABLE a" })).toBe("delete");
    expect(await fullAccessStop("mcp__db__query", { sql: "delete from a" })).toBe("delete");
  });

  it("judges a request by what it sends", async () => {
    const at = (method: string, body = "") =>
      fullAccessStop("http_request", { url: "https://example.com/", method, body });
    expect(await at("GET")).toBeNull();
    expect(await at("get", "x")).toBe("message");
    expect(await at("PUT")).toBe("message");
    expect(await at("DELETE")).toBe("delete");
  });

  it("asks before clicking and typing in other apps, not before looking", async () => {
    for (const t of ["cu_click", "cu_type", "cu_key", "cu_drag"]) {
      expect(await fullAccessStop(t, {}), t).toBe("screen");
    }
    for (const t of ["cu_screenshot", "cu_scroll", "kill_process", "open_app", "git_commit"]) {
      expect(await fullAccessStop(t, {}), t).toBeNull();
    }
  });
});

describe("where it is on", () => {
  it("is off until the user turns it on, per project or everywhere", () => {
    expect(fullAccessOn(undefined, "/p")).toBe(false);
    expect(fullAccessOn({ projects: ["/p/"] }, "/p")).toBe(true);
    expect(fullAccessOn({ projects: ["/p"] }, "/p/sub")).toBe(false);
    expect(fullAccessOn({ projects: ["/p"] }, null)).toBe(false);
    expect(fullAccessOn({ everywhere: true }, null)).toBe(true);
  });
});
