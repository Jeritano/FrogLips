import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  begin: vi.fn(async () => ({
    token: "run-1",
    workspace_root: "/now",
    unavailable: null,
  })),
  end: vi.fn(async () => true),
  reset: vi.fn(async () => 0),
}));
vi.mock("../tauri-api", () => ({
  api: { agentRunBegin: h.begin, agentRunEnd: h.end, agentRunReset: h.reset },
}));

import { releaseEarlierPageRuns, withRunLease } from "../run-lease";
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

  it("names this page load, so a remount never releases its own runs", async () => {
    await withRunLease(async () => undefined);
    releaseEarlierPageRuns();
    releaseEarlierPageRuns();
    const page = (h.begin.mock.calls[0] as unknown[])[0];
    expect(typeof page).toBe("string");
    expect((page as string).length).toBeGreaterThan(8);
    expect(h.reset.mock.calls).toEqual([[page], [page]]);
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

  it("stops a run whose caller pinned its folder", () => {
    expect(() =>
      inLeasedWorkspace(opts({ workspacePinned: true }), "/now"),
    ).toThrow(/workspace folder changed/);
    const kept = opts({ workspacePinned: true, workspaceRoot: "/now" });
    expect(inLeasedWorkspace(kept, "/now")).toBe(kept);
  });

  it("stops a subagent briefed for another folder", () => {
    expect(() => inLeasedWorkspace(opts({ _subagentDepth: 1 }), "/now")).toThrow(
      /workspace folder changed/,
    );
  });
});
