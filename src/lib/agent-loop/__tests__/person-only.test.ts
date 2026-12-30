import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * Calls that reach further than their tool normally may: a new .env file, a web
 * app on this Mac, a program that may use Ollama. A person answers each one,
 * and only that answer passes the wider reach on to the native side.
 */

const native = vi.hoisted(() => ({
  agentWriteFile: vi.fn(async (p: string, ..._rest: unknown[]) => p),
  agentWriteFiles: vi.fn(async (..._a: unknown[]) => ({ written: 1, paths: [] })),
  agentWebFetch: vi.fn(async (url: string, ..._rest: unknown[]) => ({ url, status: 200, body: "x" })),
  agentBrowserNavigate: vi.fn(async (url: string, ..._rest: unknown[]) => ({ url, title: "t" })),
  agentRunShell: vi.fn(async (..._a: unknown[]) => ({ stdout: "", stderr: "", exit_code: 0 })),
  agentRunCode: vi.fn(async (..._a: unknown[]) => ({ stdout: "", stderr: "", exit_code: 0 })),
  taskCreate: vi.fn(async (..._a: unknown[]) => ({ id: "t1" })),
  agentOpenResult: vi.fn(async (..._a: unknown[]) => ({ opened: "x", with: "Safari" })),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ...native,
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { coveredByAdvanceApproval, policyDecisionFor } from "../approvals";
import { classifyToolRisk, executeTool } from "../dispatch";
import { createEgressState, EgressGuard, openEgressState } from "../egress";
import type { Granted, ShellOpts } from "../../../types";
import { isEnvFileName, localAppUrl, personOnlyReason } from "../person-only";
import { runAgentLoop } from "../runner";
import type { ConfirmDecision } from "../types";

const LOCAL = "http://localhost:3000/";
const WIDER: [string, Record<string, unknown>][] = [
  ["web_fetch", { url: LOCAL }],
  ["browser_navigate", { url: LOCAL }],
  ["run_shell", { command: "git status", use_mac: true }],
  ["run_shell", { command: "git status", use_ollama: true }],
  ["run_code", { language: "python", code: "x", use_ollama: true }],
  ["task_create", { command: "npm run dev", use_ollama: true }],
  ["run_code", { language: "python", code: "x", use_mac: true }],
  ["task_create", { command: "npm run dmg", use_mac: true }],
  ["write_file", { path: "/p/.env", content: "A=1" }],
  ["write_files", { files: [{ path: "/p/.env", content: "A=1" }] }],
];

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => Object.values(native).forEach((m) => m.mockClear()));

describe("which calls need a person", () => {
  it("knows a web app on this Mac by its exact names", () => {
    for (const u of [LOCAL, "http://127.0.0.1:5173/a?b", "https://[::1]:8443/"]) {
      expect(localAppUrl(u), u).not.toBeNull();
    }
    for (const u of [
      "http://localhost.example.com/",
      "http://app.localhost/",
      "http://127.0.0.2/",
      "http://0.0.0.0/",
      "http://192.168.1.1/",
      "ftp://localhost/",
      "file:///etc/hosts",
      "",
      undefined,
    ]) {
      expect(localAppUrl(u), String(u)).toBeNull();
    }
  });

  it("knows a settings file by name", () => {
    for (const p of [".env", "/p/.env", "app/.env.local", "~/x/.env.example"]) {
      expect(isEnvFileName(p), p).toBe(true);
    }
    for (const p of [".envrc", "x.env", ".env.", ".env/x", "env", "", undefined]) {
      expect(isEnvFileName(p), String(p)).toBe(false);
    }
  });

  it("leaves the plain calls of the same tools alone", () => {
    expect(personOnlyReason("web_fetch", { url: "https://example.com/" })).toBeNull();
    expect(personOnlyReason("http_request", { url: LOCAL })).toBeNull();
    expect(personOnlyReason("run_shell", { command: "ls", use_ollama: false })).toBeNull();
    expect(personOnlyReason("write_file", { path: "a.ts" })).toBeNull();
    expect(personOnlyReason("write_files", { files: [null, { path: "a.ts" }] })).toBeNull();
  });

  it("is covered by no policy and no approval given ahead of time", async () => {
    const policy = {
      auto_approve_dangerous_tools: WIDER.map(([t]) => t),
      allowed_shell_prefixes: ["git status"],
      allowed_write_paths: ["*"],
    };
    const given = {
      trustRun: true,
      approveAllShell: true,
      approveAllWrite: true,
      approvedShellPrefixes: ["git status"],
    };
    for (const [tool, args] of WIDER) {
      expect(personOnlyReason(tool, args), tool).not.toBeNull();
      expect(await classifyToolRisk(tool, args), tool).not.toBe("normal");
      expect(policyDecisionFor(policy, tool, args, "normal", "/p"), tool).toBe("needs-confirm");
      expect(coveredByAdvanceApproval(tool, args, "normal", given, "/p"), tool).toBe(false);
    }
  });
});

describe("what reaches the native side", () => {
  it("passes the wider reach on only with the person's approval", async () => {
    const sent = async (personApproved: boolean) => {
      Object.values(native).forEach((m) => m.mockClear());
      for (const [tool, args] of WIDER) await executeTool(tool, args, { personApproved });
      const shell = native.agentRunShell.mock.calls.map((c) => c[1] as ShellOpts | undefined);
      return {
        fetch: native.agentWebFetch.mock.calls[0][2] === true,
        browse: native.agentBrowserNavigate.mock.calls[0][2] === true,
        shell: shell.some((o) => o?.use_ollama === true),
        shellMac: shell.some((o) => o?.use_mac === true),
        code: (native.agentRunCode.mock.calls[0][5] as Granted).ollama === true,
        codeMac: (native.agentRunCode.mock.calls[1][5] as Granted).mac === true,
        task: (native.taskCreate.mock.calls[0][3] as Granted).ollama === true,
        taskMac: (native.taskCreate.mock.calls[1][3] as Granted).mac === true,
        file: native.agentWriteFile.mock.calls[0][2] === true,
        files: native.agentWriteFiles.mock.calls[0][1] === true,
      };
    };
    expect(new Set(Object.values(await sent(true)))).toEqual(new Set([true]));
    expect(new Set(Object.values(await sent(false)))).toEqual(new Set([false]));
  });

  it("does not widen an approved plain call", async () => {
    const options = { personApproved: true };
    await executeTool("web_fetch", { url: "https://example.com/" }, options);
    await executeTool("run_shell", { command: "ls" }, options);
    await executeTool("write_file", { path: "a.ts", content: "" }, options);
    expect(native.agentWebFetch.mock.calls[0]).toHaveLength(2);
    expect(native.agentRunShell.mock.calls[0][1]).not.toHaveProperty("use_ollama");
    expect(native.agentWriteFile.mock.calls[0]).toHaveLength(2);
  });
});

function scriptedFetch(turns: unknown[][]) {
  const responses = [
    ...turns.map((tool_calls) => ({
      message: { content: "", tool_calls },
      prompt_eval_count: 1,
      eval_count: 1,
    })),
    { message: { content: "done" }, prompt_eval_count: 1, eval_count: 1 },
  ];
  let i = 0;
  return vi.fn(
    async () =>
      new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

async function run(
  calls: [string, Record<string, unknown>][],
  decide: (tool: string) => ConfirmDecision,
) {
  vi.stubGlobal(
    "fetch",
    scriptedFetch(
      calls.map(([name, args], i) => [
        { id: `c${i}`, type: "function", function: { name, arguments: args } },
      ]),
    ),
  );
  const asked: string[] = [];
  let last: Message[] = [];
  await runAgentLoop({
    model: "test",
    messages: [{ conversation_id: 1, role: "user", content: "go" }],
    conversationId: 1,
    workspaceRoot: "/p",
    onUpdate: (m: Message[]) => (last = m),
    onStatusChange: () => {},
    onMetrics: () => {},
    requestConfirmation: async (tool) => {
      asked.push(tool);
      return decide(tool);
    },
    signal: new AbortController().signal,
  });
  return { asked, last };
}

describe("in a run", () => {
  it("asks for every such call, also after the run was trusted", async () => {
    const { asked } = await run(
      [
        ["write_file", { path: "/p/a.txt", content: "a" }],
        ["web_fetch", { url: LOCAL }],
        ["web_fetch", { url: `${LOCAL}b` }],
        ["run_shell", { command: "git status", use_ollama: true }],
      ],
      () => ({ approve: true, trustRun: true, remember: true, allowHost: true, reason: "user_allow" }),
    );
    expect(asked).toEqual(["write_file", "web_fetch", "web_fetch", "run_shell"]);
    expect(native.agentWebFetch.mock.calls.map((c) => c[2])).toEqual([true, true]);
    expect(native.agentRunShell.mock.calls[0][1]).toMatchObject({ use_ollama: true, asked: true });
  });

  it("does not run one on an approval nobody gave", async () => {
    const { asked, last } = await run(
      [
        ["web_fetch", { url: LOCAL }],
        ["run_shell", { command: "git status", use_ollama: true }],
      ],
      () => ({ approve: true }),
    );
    expect(asked).toEqual(["web_fetch", "run_shell"]);
    expect(native.agentWebFetch).not.toHaveBeenCalled();
    expect(native.agentRunShell).not.toHaveBeenCalled();
    const answers = last.filter((m) => m.role === "tool").map((m) => m.content);
    expect(answers).toHaveLength(2);
    for (const a of answers) expect(a).toContain("a person must approve");
  });
});

describe("sending data on after a local page", () => {
  it("counts its content as the user's own data", async () => {
    const confirm = async (): Promise<ConfirmDecision> => ({ approve: false, reason: "user_deny" });
    const g = new EgressGuard(createEgressState(), undefined, confirm);
    // The approval step asks for the local page itself.
    expect((await g.check("web_fetch", { url: LOCAL })).verdict).toBe("allow");
    g.noteResult("web_fetch", { url: LOCAL });
    expect([...g.state.carries].sort()).toEqual(["local", "untrusted"]);
    expect((await g.check("web_fetch", { url: LOCAL })).verdict).toBe("allow");
    expect((await g.check("web_fetch", { url: "https://example.com/?d=1" })).verdict).toBe("ask");
    // Tools that may not reach this Mac get no exception.
    expect((await g.check("http_request", { url: LOCAL })).verdict).toBe("ask");

    const deny = new EgressGuard(g.state, { mode: "deny" }, confirm);
    expect((await deny.check("web_fetch", { url: LOCAL })).verdict).toBe("deny");
  });

  it("remembers it from an earlier call in the conversation", () => {
    const state = (args: Record<string, unknown> | string) =>
      openEgressState({ conversationId: 0 }, [
        {
          conversation_id: 0,
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "1", type: "function", function: { name: "browser_navigate", arguments: args } },
          ],
        } as Message,
      ]).carries.has("local");
    expect(state({ url: LOCAL })).toBe(true);
    expect(state(JSON.stringify({ url: LOCAL }))).toBe(true);
    expect(state({ url: "https://example.com/" })).toBe(false);
    expect(state("not json")).toBe(false);
  });
});
