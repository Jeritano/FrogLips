import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * The runner rates each call with the run's workspace, so a patch to a
 * project's own dotfiles (relative paths resolve against the workspace) can
 * ride "approve all writes", while the same patch with no workspace resolves
 * against home and must be confirmed on its own.
 */

const { applyPatchMock } = vi.hoisted(() => ({
  applyPatchMock: vi.fn(async (_patch: string) => ({ ok: true, files: 1 })),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    // The daemon reports the test model as running on this Mac.
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentApplyPatch: applyPatchMock,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: vi.fn(async () => undefined),
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    policyLoad: vi.fn(async () => null),
  },
}));

import { runAgentLoop } from "../runner";
import type { AgentRunOptions } from "../types";

const PATCH = [
  "--- a/.github/workflows/ci.yml",
  "+++ b/.github/workflows/ci.yml",
  "@@ -1 +1 @@",
  "-on: push",
  "+on: [push]",
  "",
].join("\n");

function scriptedFetch() {
  const responses = [
    {
      message: {
        content: "",
        tool_calls: [
          {
            id: "tc-1",
            type: "function",
            function: { name: "apply_patch", arguments: { patch: PATCH } },
          },
        ],
      },
      prompt_eval_count: 1,
      eval_count: 1,
    },
    { message: { content: "done" }, prompt_eval_count: 1, eval_count: 1 },
  ];
  let i = 0;
  return vi.fn(
    async () =>
      new Response(JSON.stringify(responses[i++] ?? responses[1]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

async function run(workspaceRoot: string | null) {
  vi.stubGlobal("fetch", scriptedFetch());
  const asked: string[] = [];
  const opts: AgentRunOptions = {
    model: "test",
    messages: [{ conversation_id: 1, role: "user", content: "fix ci" }],
    conversationId: 1,
    workspaceRoot,
    approveAllWrite: true,
    onUpdate: (_m: Message[]) => {},
    onStatusChange: () => {},
    onMetrics: () => {},
    requestConfirmation: async (tool, _args, risk) => {
      asked.push(`${tool}:${risk}`);
      return { approve: true };
    },
    signal: new AbortController().signal,
  };
  await runAgentLoop(opts);
  return asked;
}

describe("runner risk uses the run's workspace", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    applyPatchMock.mockClear();
  });

  it("a project dotfile patch rides approve-all-writes inside the workspace", async () => {
    const asked = await run("/Users/tester/projects/app");
    expect(asked).toEqual([]);
    expect(applyPatchMock).toHaveBeenCalledTimes(1);
  });

  it("the same patch with no workspace lands in home and is confirmed", async () => {
    const asked = await run(null);
    expect(asked).toEqual(["apply_patch:destructive"]);
  });
});
