// A click or typed text in the browser tool names the open page in its
// approval, and is sent for that page only.

import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  page: vi.fn(async (): Promise<string | null> => "https://bank.test/pay?to=1"),
  fill: vi.fn(async (..._a: unknown[]) => ({ ok: true })),
  audit: vi.fn(async (_e: Record<string, unknown>) => undefined),
}));

vi.mock("../../tauri-api", () => ({
  api: {
    ollamaListenerCheck: async () => undefined,
    modelMetadata: async () => ({ context_length: null, vision: null, remote: false, source: "ollama" }),
    agentBrowserPage: m.page,
    agentBrowserFill: m.fill,
    agentCancelShell: async () => {},
    agentAuditRecord: m.audit,
    agentSessionMetricsRecord: async () => undefined,
    settingsGet: async () => ({ saved_apis: [] }),
    claudeSkillList: async () => [],
    mcpListServers: async () => [],
  },
}));

import { runAgentLoop } from "../runner";
import type { AgentRunOptions, ConfirmDecision } from "../types";

function backend() {
  const turns = [
    {
      content: "",
      tool_calls: [
        {
          id: "t1",
          type: "function",
          function: { name: "browser_fill", arguments: { selector: "#to", value: "me" } },
        },
      ],
    },
    { content: "ok" },
  ];
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ message: turns[i++], prompt_eval_count: 1, eval_count: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ),
  );
}

const run = (confirm: AgentRunOptions["requestConfirmation"], extra: Partial<AgentRunOptions> = {}) =>
  runAgentLoop({
    model: "local-llama",
    messages: [{ conversation_id: 1, role: "user", content: "fill it in" }],
    conversationId: 1,
    workspaceRoot: null,
    onUpdate: () => {},
    onStatusChange: () => {},
    requestConfirmation: confirm,
    signal: new AbortController().signal,
    ...extra,
  });

const answer = () =>
  vi.fn(async (..._a: unknown[]): Promise<ConfirmDecision> => ({ approve: true, reason: "user_allow" }));

afterEach(() => {
  vi.unstubAllGlobals();
  for (const f of Object.values(m)) f.mockClear();
});

describe("typing into the browser's page", () => {
  it("shows the page and types for that page", async () => {
    backend();
    const confirm = answer();
    // The page moves on after the person was shown where it was.
    m.page.mockResolvedValueOnce("https://bank.test/pay?to=1");
    m.page.mockResolvedValueOnce("https://bank.test/pay?to=1");
    m.page.mockResolvedValue("https://bank.test/other");
    await run(confirm);
    expect(confirm.mock.calls[0][3]).toMatchObject({ page: "https://bank.test/pay?to=1" });
    expect(m.fill).toHaveBeenCalledWith("#to", "me", "https://bank.test/pay?to=1", false);
  });

  it("asks nothing when no page is open", async () => {
    backend();
    m.page.mockResolvedValue(null);
    const confirm = answer();
    await run(confirm);
    expect(confirm).not.toHaveBeenCalled();
    expect(m.fill).not.toHaveBeenCalled();
    expect(m.audit.mock.calls.map((c) => c[0]).pop()?.error_kind).toBe("no_page");
  });

  it("runs without asking under Full access", async () => {
    backend();
    m.page.mockResolvedValue("https://bank.test/");
    const confirm = answer();
    await run(confirm, { fullAccess: () => true });
    expect(confirm).not.toHaveBeenCalled();
    expect(m.fill).toHaveBeenCalledWith("#to", "me", "https://bank.test/", false);
  });
});
