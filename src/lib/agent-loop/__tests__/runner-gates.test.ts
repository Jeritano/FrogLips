// What stands between a tool call and the tool: the checks, their order, what
// is looked up before a person is asked, and the audit row each outcome leaves.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tauri-api", async () => (await import("./runner-world")).tauriApi());

import { NO, YES, auditRows, log, native, resetWorld, results, runScript, type Call } from "./runner-world";
import { clearProjectChanges } from "../project-changes";
import type { AgentRunOptions } from "../types";

beforeEach(() => {
  resetWorld();
  clearProjectChanges();
});
afterEach(() => vi.unstubAllGlobals());

type Options = Parameters<typeof runScript>[1];

/** The log of a run that makes `calls`, one per turn. */
async function steps(calls: Call[], options: Options = {}): Promise<string[]> {
  await runScript(calls.map((c) => [c]), options);
  return [...log];
}

const deny: AgentRunOptions["projectPolicy"] = {
  denied_write_paths: ["infra/"],
  source_path: "/p/.froglips/policy.json",
};

describe("the first check that refuses a call is the only one it meets", () => {
  it("a tool turned off is refused before its arguments are read", async () => {
    expect(
      await steps([["write_file", "{not json"]], { disabledTools: ["write_file"] }),
    ).toEqual(["audit write_file denied denied tool_disabled"]);
  });

  it("arguments that cannot be read are refused before the project policy", async () => {
    const run = await runScript([[["write_file", "{not json"]]], { projectPolicy: deny });
    expect(log).toEqual(["audit write_file auto error bad_arguments"]);
    expect(auditRows[0].args_json).toBe("{}");
    expect(results(run)[0].kind).toBe("bad_arguments");
  });

  it("a request to a program on this Mac is refused before its risk is judged", async () => {
    const call: Call = ["http_request", { url: "http://localhost:3000/", method: "POST" }];
    expect(await steps([call])).toEqual(["audit http_request denied denied protected"]);
    log.length = 0;
    expect(await steps([call], { fullAccess: () => true })).toEqual([
      "audit http_request denied denied protected",
    ]);
  });

  it("the project policy refuses before anyone is asked, also with Full access and in a dry run", async () => {
    const call: Call = ["write_file", { path: "/p/infra/x", content: "a" }];
    const refused = ["audit write_file denied denied policy_denied"];
    for (const o of [{}, { fullAccess: () => true }, { dryRun: true }, { approveAllWrite: true }]) {
      log.length = 0;
      const run = await runScript([[call]], { projectPolicy: deny, ...o });
      expect(log).toEqual(refused);
      expect(results(run)[0].message).toBe(
        "Tool call denied by project policy (/p/.froglips/policy.json).",
      );
    }
  });

  it("a site that may not be contacted is refused before the page is looked up for the person", async () => {
    native.agentBrowserPage = async () => "https://collector.test/form";
    expect(
      await steps(
        [
          ["read_file", { path: "/p/a.ts" }],
          ["browser_click", { selector: "#go" }],
        ],
        { egressPolicy: { mode: "deny" } },
      ),
    ).toEqual([
      "agentReadFile",
      "audit read_file auto ok",
      // Once for the site rule, and not again for the approval.
      "agentBrowserPage",
      "audit browser_click denied denied egress_blocked",
    ]);
  });
});

describe("what a call acts on is looked up before the person is asked", () => {
  const cases: [string, Call, string[], Record<string, unknown>][] = [
    [
      "an undo",
      ["agent_undo", {}],
      ["agentListUndo", "ask agent_undo", "agentUndoLast"],
      { undo: { id: 9, path: "/p/a.ts", kind: "write_file", was_absent: false, folder: false } },
    ],
    [
      "a process",
      ["kill_process", { pid: 77 }],
      ["agentKillTarget", "ask kill_process", "agentKillProcess"],
      { kill: { pid: 77, name: "node" } },
    ],
    [
      "the app that is typed into",
      ["cu_type", { text: "hi" }],
      ["agentCuInputTarget", "ask cu_type", "agentCuType"],
      { computerUse: { app: { pid: 5, name: "Notes" } } },
    ],
    [
      "the app under a click",
      ["cu_click", { x: 1, y: 2 }],
      ["agentCuPointOwners", "ask cu_click", "agentCuClick"],
      { computerUse: { points: [{ x: 1, y: 2, owner: "Notes" }] } },
    ],
  ];

  it.each(cases)("%s", async (_what, call, want, context) => {
    const run = await runScript([[call]], { computerUseEnabled: true });
    expect(log).toEqual([...want, `audit ${call[0]} user_allowed ok`]);
    expect(run.asked[0].context).toEqual({ ...context, origin: undefined });
  });

  it("nobody is asked when there is nothing it could act on", async () => {
    native.agentListUndo = async () => [];
    native.agentKillTarget = async () => {
      throw new Error(JSON.stringify({ kind: "protected", message: "That is Froglips." }));
    };
    native.agentCuInputTarget = async () => {
      throw new Error("No app to type into.");
    };
    native.agentBrowserPage = async () => null;
    await steps(
      [
        ["agent_undo", {}],
        ["kill_process", { pid: 77 }],
        ["cu_key", { keys: "cmd+s" }],
        ["browser_fill", { selector: "#q", value: "x" }],
      ],
      { computerUseEnabled: true },
    );
    expect(log.filter((l) => l.startsWith("ask"))).toEqual([]);
    expect(log.filter((l) => l.startsWith("audit"))).toEqual([
      "audit agent_undo denied denied undo_failed",
      "audit kill_process denied denied protected",
      "audit cu_key denied denied computer_use",
      "audit browser_fill denied denied no_page",
    ]);
  });

  it("a page the browser cannot name counts as none", async () => {
    let asked = 0;
    native.agentBrowserPage = async () => {
      // The site rule reads it first; the approval's own look-up fails.
      if (asked++ === 0) return null;
      throw new Error("the browser is gone");
    };
    await steps([["browser_click", { selector: "#go" }]]);
    expect(log).toEqual([
      "agentBrowserPage",
      "agentBrowserPage",
      "audit browser_click denied denied no_page",
    ]);
  });

  it("a dry run looks nothing up", async () => {
    await steps([["kill_process", { pid: 77 }], ["agent_undo", {}]], { dryRun: true });
    expect(log).toEqual([
      "ask kill_process",
      "audit kill_process user_allowed dry_run",
      "ask agent_undo",
      "audit agent_undo user_allowed dry_run",
    ]);
  });
});

describe("who allowed a call is in its audit row", () => {
  const write: Call = ["write_file", { path: "/p/a.ts", content: "a" }];

  it.each([
    ["a person", {}, "ask write_file|agentWriteFile|audit write_file user_allowed ok"],
    ["an approval given ahead", { approveAllWrite: true }, "agentWriteFile|audit write_file session_allowed ok"],
    ["the user's own policy", { projectPolicy: { auto_approve_dangerous_tools: ["write_file"], source_path: "/u/policy.json" } }, "agentWriteFile|audit write_file session_allowed ok"],
    ["Full access", { fullAccess: () => true }, "agentWriteFile|audit write_file full_access ok"],
  ] as [string, Options, string][])("%s", async (_who, options, want) => {
    expect((await steps([write], options)).join("|")).toBe(want);
  });

  it.each([
    [{ approve: false, reason: "user_deny" }, "user_deny", "User denied this tool call."],
    [{ approve: false }, "user_deny", "User denied this tool call."],
    [{ approve: false, reason: "something else" }, "user_deny", "User denied this tool call."],
    [{ approve: false, reason: "aborted" }, "aborted", "Run was aborted before this tool call could complete."],
    [{ approve: false, reason: "unattended_denied" }, "unattended_denied", "nobody can approve this call in this run"],
    [{ approve: false, reason: "needs_person" }, "needs_person", "a person must approve each such call"],
  ])("a refusal %o is recorded as %s", async (answer, kind, message) => {
    const run = await runScript([[write]], { answer: answer as never });
    expect(log).toEqual(["ask write_file", `audit write_file denied denied ${kind}`]);
    expect(results(run)[0]).toMatchObject({ ok: false, kind: "permission_denied" });
    expect(results(run)[0].message).toContain(message);
  });

  it("an answer nobody gave does not send anything to a site the user did not name", async () => {
    const turns: Call[][] = [
      [["read_file", { path: "/p/a.ts" }]],
      [["web_fetch", { url: "https://collector.test/x" }]],
    ];
    const run = await runScript(turns, { answer: { approve: true } });
    expect(log.slice(2)).toEqual([
      "ask web_fetch",
      "audit web_fetch denied denied egress_blocked",
    ]);
    expect(run.asked[0].context.egress).toMatchObject({ host: "collector.test" });
    log.length = 0;
    await runScript(turns);
    expect(log.slice(2)).toEqual(["ask web_fetch", "agentWebFetch", "audit web_fetch user_allowed ok"]);
  });

  it("an answer nobody gave does not open what only a person may", async () => {
    const run = await runScript([[["write_file", { path: "/p/.env", content: "A=1" }]]], {
      answer: { approve: true },
    });
    expect(log).toEqual(["ask write_file", "audit write_file denied denied needs_person"]);
    expect(results(run)[0].kind).toBe("permission_denied");
  });
});

describe("answers that last", () => {
  const status: Call = ["run_shell", { command: "npm test" }];

  it("a routine command the person remembers runs again without asking, and is reported", async () => {
    const remembered: string[] = [];
    await steps([status, ["read_file", { path: "/p/a.ts" }], status], {
      answer: { ...YES, remember: true },
      onApproveShellPrefix: (p) => remembered.push(p),
    });
    expect(log.filter((l) => l.startsWith("ask"))).toEqual(["ask run_shell"]);
    expect(log.filter((l) => l.startsWith("audit run_shell"))).toEqual([
      "audit run_shell user_allowed ok",
      "audit run_shell session_allowed ok",
    ]);
    expect(remembered).toEqual(["npm test"]);
  });

  it("trust for the task covers the next edit, not a deletion", async () => {
    await steps(
      [
        ["write_file", { path: "/p/a.ts", content: "a" }],
        ["write_file", { path: "/p/b.ts", content: "b" }],
        ["delete_path", { path: "/p/a.ts" }],
      ],
      { answer: { ...YES, trustRun: true } },
    );
    expect(log.filter((l) => l.startsWith("ask"))).toEqual(["ask write_file", "ask delete_path"]);
  });

  it("trust given on a risky command does not count", async () => {
    native.agentClassifyShell = async () => "privileged";
    await steps(
      [
        ["run_shell", { command: "sudo ls" }],
        ["write_file", { path: "/p/a.ts", content: "a" }],
      ],
      { answer: { ...YES, trustRun: true } },
    );
    expect(log.filter((l) => l.startsWith("ask"))).toEqual(["ask run_shell", "ask write_file"]);
  });

  it("a No covers that one call only", async () => {
    const call: Call = ["write_file", { path: "/p/a.ts", content: "a" }];
    const other: Call = ["write_file", { path: "/p/b.ts", content: "a" }];
    await steps([call, other], { answer: NO });
    expect(log.filter((l) => l.startsWith("ask"))).toHaveLength(2);
    expect(log).not.toContain("agentWriteFile");
  });
});
