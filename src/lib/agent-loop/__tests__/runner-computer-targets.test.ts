// Desktop input names where it lands before it is approved, typing goes only
// to the app the approval named, and input aimed at Froglips is refused.

import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
  inputTarget: vi.fn(async (): Promise<unknown> => ({
    pid: 4242,
    name: "TextEdit",
    bundle_id: "com.apple.TextEdit",
  })),
  pointOwners: vi.fn(
    async (_p: [number, number][], _drag?: boolean): Promise<string[]> => ["Finder"],
  ),
  type: vi.fn(async (_t: string, _pid: number) => ({ ok: true })),
  key: vi.fn(async (_k: string, _pid: number) => ({ ok: true })),
  click: vi.fn(async () => ({ ok: true })),
  drag: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    // The program on Ollama's port passes the native check.
    ollamaListenerCheck: vi.fn(async () => undefined),
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentCuInputTarget: m.inputTarget,
    agentCuPointOwners: m.pointOwners,
    agentCuType: m.type,
    agentCuKey: m.key,
    agentCuClick: m.click,
    agentCuDrag: m.drag,
    agentClassifyShell: vi.fn(async () => "normal"),
    agentClassifyApplescript: vi.fn(async () => "normal"),
    agentClassifyHttp: vi.fn(async () => "normal"),
    agentCancelShell: vi.fn(async () => {}),
    agentAuditRecord: m.audit,
    agentSessionMetricsRecord: vi.fn(async () => undefined),
    settingsGet: vi.fn(async () => ({ saved_apis: [], computer_use_enabled: true })),
    claudeSkillList: vi.fn(async () => []),
    mcpListServers: vi.fn(async () => []),
  },
}));

import { runAgentLoop } from "../runner";
import type { AgentRunOptions, ConfirmDecision } from "../types";

function toolCall(id: string, name: string, args: object) {
  return {
    message: {
      content: "",
      tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
    },
    prompt_eval_count: 1,
    eval_count: 1,
  };
}

const final = (text: string) => ({
  message: { content: text },
  prompt_eval_count: 1,
  eval_count: 1,
});

function backend(responses: object[]) {
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(responses[i++] ?? final("done")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

const answer = (d: ConfirmDecision) => vi.fn(async (..._a: unknown[]) => d);

function opts(confirm: (...a: unknown[]) => Promise<ConfirmDecision>): AgentRunOptions {
  return {
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "use the desktop" }],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: () => {},
    onStatusChange: () => {},
    requestConfirmation: confirm,
    signal: new AbortController().signal,
    computerUseEnabled: true,
  };
}

function lastRow(): Record<string, unknown> {
  const rows = m.audit.mock.calls.map((c) => c[0]);
  return rows[rows.length - 1] ?? {};
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const f of Object.values(m)) f.mockClear();
});

describe("computer use targets", () => {
  it("names the app typing goes to in the approval, and types only there", async () => {
    backend([toolCall("t1", "cu_type", { text: "hello" }), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(confirm).toHaveBeenCalledWith(
      "cu_type",
      { text: "hello" },
      expect.anything(),
      expect.objectContaining({
        computerUse: { app: { pid: 4242, name: "TextEdit", bundle_id: "com.apple.TextEdit" } },
      }),
    );
    expect(m.type).toHaveBeenCalledWith("hello", 4242);
  });

  it("sends keys to the named app, and nothing when no app can take them", async () => {
    backend([toolCall("t1", "cu_key", { keys: "cmd+s" }), final("ok")]);
    await runAgentLoop(opts(answer({ approve: true, reason: "user_allow" })));
    expect(m.key).toHaveBeenCalledWith("cmd+s", 4242);

    m.inputTarget.mockRejectedValueOnce(new Error("No app other than Froglips has a window in front"));
    backend([toolCall("t2", "cu_key", { keys: "cmd+q" }), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(confirm).not.toHaveBeenCalled();
    expect(m.key).toHaveBeenCalledTimes(1);
    expect(lastRow().error_kind).toBe("computer_use");
  });

  it("refuses a click on a Froglips window before asking", async () => {
    m.pointOwners.mockRejectedValueOnce(new Error("That point is on a Froglips window"));
    backend([toolCall("t1", "cu_click", { x: 10, y: 20 }), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(m.pointOwners).toHaveBeenCalledWith([[10, 20]], false);
    expect(confirm).not.toHaveBeenCalled();
    expect(m.click).not.toHaveBeenCalled();
    expect(lastRow().error_kind).toBe("computer_use");
  });

  it("checks a drag's whole path before asking, and names its two ends", async () => {
    m.pointOwners.mockResolvedValueOnce(["Finder", "Notes"]);
    backend([toolCall("t1", "cu_drag", { x1: 1, y1: 2, x2: 300, y2: 400 }), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(m.pointOwners).toHaveBeenCalledWith(
      [
        [1, 2],
        [300, 400],
      ],
      true,
    );
    expect(confirm).toHaveBeenCalledWith(
      "cu_drag",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        computerUse: {
          points: [
            { x: 1, y: 2, owner: "Finder" },
            { x: 300, y: 400, owner: "Notes" },
          ],
        },
      }),
    );

    // A path that crosses a Froglips window is refused before anyone is asked.
    m.pointOwners.mockRejectedValueOnce(new Error("That point is on a Froglips window"));
    backend([toolCall("t2", "cu_drag", { x1: 1, y1: 2, x2: 300, y2: 400 }), final("ok")]);
    const second = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(second));
    expect(second).not.toHaveBeenCalled();
    expect(lastRow().error_kind).toBe("computer_use");
  });

  it("names the app under a click in the approval", async () => {
    backend([toolCall("t1", "cu_click", { x: 10, y: 20 }), final("ok")]);
    const confirm = answer({ approve: true, reason: "user_allow" });
    await runAgentLoop(opts(confirm));
    expect(confirm).toHaveBeenCalledWith(
      "cu_click",
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        computerUse: { points: [{ x: 10, y: 20, owner: "Finder" }] },
      }),
    );
    expect(m.click).toHaveBeenCalled();
  });
});
