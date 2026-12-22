import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types";

/**
 * A tool call whose reply never arrives must not hold the run until the user
 * presses Stop: `executeTool` resolves it with a `timeout` result once it
 * passes TOOL_CALL_CEILING_MS. Calls that settle in time are unaffected.
 */

const { listDirMock, readFileMock, auditMock } = vi.hoisted(() => ({
  listDirMock: vi.fn(),
  readFileMock: vi.fn(),
  auditMock: vi.fn(async () => undefined),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    // The daemon reports the test model as running on this Mac.
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentListDir: listDirMock,
    agentReadFile: readFileMock,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: auditMock,
    agentSessionMetricsRecord: vi.fn(async () => undefined),
  },
}));

import { TOOL_CALL_CEILING_MS, executeTool } from "../dispatch";
import { runAgentLoop } from "../runner";

const never = () => new Promise<never>(() => {});

describe("tool call ceiling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    listDirMock.mockReset();
    readFileMock.mockReset();
    auditMock.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sits above every native tool limit", () => {
    // Shell, code and questions to the user stop natively at 10 minutes.
    expect(TOOL_CALL_CEILING_MS).toBeGreaterThan(10 * 60_000);
  });

  it("resolves a call that never settles with a timeout result", async () => {
    readFileMock.mockImplementation(never);
    let out: string | null = null;
    void executeTool("read_file", { path: "/a" }).then((r) => (out = r));
    await vi.advanceTimersByTimeAsync(TOOL_CALL_CEILING_MS - 1);
    expect(out).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!);
    expect(parsed.ok).toBe(false);
    expect(parsed.kind).toBe("timeout");
    expect(parsed.message).toContain("read_file");
  });

  it("returns a slow call's own result when it settles in time", async () => {
    readFileMock.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ path: "/a", content: "hello" }),
            TOOL_CALL_CEILING_MS - 60_000,
          ),
        ),
    );
    const p = executeTool("read_file", { path: "/a" });
    await vi.advanceTimersByTimeAsync(TOOL_CALL_CEILING_MS);
    expect(JSON.parse(await p)).toEqual({ path: "/a", content: "hello" });
    // The ceiling timer was cleared, so nothing is left pending.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a tool error through unchanged", async () => {
    readFileMock.mockRejectedValue(new Error("no such file"));
    await expect(executeTool("read_file", { path: "/a" })).rejects.toThrow(
      "no such file",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets the run continue past a tool whose reply was lost", async () => {
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));
    listDirMock.mockImplementation(() => {
      started();
      return never();
    });
    const replies = [
      {
        message: {
          content: "",
          tool_calls: [
            {
              id: "tc-1",
              type: "function",
              function: { name: "list_dir", arguments: { path: "/tmp/w" } },
            },
          ],
        },
      },
      { message: { content: "Could not list it." } },
    ];
    let i = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(replies[i++] ?? replies[1]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    const updates: Message[][] = [];
    const run = runAgentLoop({
      model: "test",
      messages: [{ conversation_id: 1, role: "user", content: "list it" }],
      conversationId: 1,
      workspaceRoot: null,
      onUpdate: (m) => updates.push([...m]),
      onStatusChange: () => {},
      requestConfirmation: async () => ({ approve: true }),
      signal: new AbortController().signal,
    });
    await toolStarted;
    await vi.advanceTimersByTimeAsync(TOOL_CALL_CEILING_MS);
    await expect(run).resolves.toBe("Could not list it.");
    const last = updates[updates.length - 1];
    const toolTurn = last.find((m) => m.role === "tool");
    expect(JSON.parse(toolTurn!.content).kind).toBe("timeout");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tool_name: "list_dir",
        outcome: "error",
        error_kind: "timeout",
      }),
    );
  });
});
