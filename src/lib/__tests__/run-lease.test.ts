import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  begin: vi.fn(async () => ({
    token: "run-1",
    workspace_root: "/now",
    unavailable: null,
  })),
  end: vi.fn(async () => true),
}));
vi.mock("../tauri-api", () => ({
  api: { agentRunBegin: h.begin, agentRunEnd: h.end },
}));

import { withRunLease } from "../run-lease";
import { inLeasedWorkspace } from "../agent-loop/runner";
import type { AgentRunOptions } from "../agent-loop/types";

const opts = (over: Partial<AgentRunOptions> = {}) =>
  ({
    workspaceRoot: "/then",
    projectPolicy: { source_path: "/then/.froglips/policy.json" },
    ...over,
  }) as AgentRunOptions;

describe("withRunLease", () => {
  it("ends exactly its own run, also when the work throws", async () => {
    await expect(
      withRunLease(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(h.end).toHaveBeenCalledWith("run-1");
  });
});

describe("inLeasedWorkspace", () => {
  it("keeps a run whose folder is still the one in force", () => {
    const o = opts({ workspaceRoot: "/now" });
    expect(inLeasedWorkspace(o, "/now")).toBe(o);
  });

  it("moves a chat run to the folder in force and reloads its policy", () => {
    const moved = inLeasedWorkspace(opts(), "/now");
    expect(moved.workspaceRoot).toBe("/now");
    expect(moved.projectPolicy).toBeUndefined();
  });

  it("stops a subagent briefed for another folder", () => {
    expect(() => inLeasedWorkspace(opts({ _subagentDepth: 1 }), "/now")).toThrow(
      /workspace folder changed/,
    );
  });
});
