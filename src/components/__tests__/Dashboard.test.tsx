import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DashboardSummary } from "../../types";

/* Mock the Tauri API so the dashboard renders against a fixed empty/non-empty
   summary without hitting the IPC bridge. */
const emptySummary: DashboardSummary = {
  window_since_ts: 0,
  window_until_ts: 0,
  tool_counts: [],
  tool_latency: [],
  approval_counts: [],
  session_metrics: [],
  total_prompt_tokens: 0,
  total_completion_tokens: 0,
};

const populatedSummary: DashboardSummary = {
  window_since_ts: 0,
  window_until_ts: 0,
  tool_counts: [
    { tool_name: "read_file", count: 12 },
    { tool_name: "run_shell", count: 4 },
  ],
  tool_latency: [
    {
      tool_name: "read_file",
      count: 12,
      avg_ms: 23.5,
      p50_ms: 21,
      p95_ms: 60,
      max_ms: 90,
    },
    {
      tool_name: "run_shell",
      count: 4,
      avg_ms: 410,
      p50_ms: 300,
      p95_ms: 900,
      max_ms: 1200,
    },
  ],
  approval_counts: [
    { approval: "auto", count: 10 },
    { approval: "user_allowed", count: 3 },
    { approval: "denied", count: 1 },
  ],
  session_metrics: [
    {
      id: 1,
      ts: 1_700_000_000_000,
      conversation_id: "1",
      iterations: 4,
      tool_calls: 3,
      total_tool_ms: 1000,
      total_llm_ms: 2000,
      prompt_tokens: 800,
      completion_tokens: 200,
    },
    {
      id: 2,
      ts: 1_700_000_900_000,
      conversation_id: "1",
      iterations: 7,
      tool_calls: 6,
      total_tool_ms: 1800,
      total_llm_ms: 3500,
      prompt_tokens: 1100,
      completion_tokens: 450,
    },
  ],
  total_prompt_tokens: 1900,
  total_completion_tokens: 650,
};

let summaryToReturn: DashboardSummary = emptySummary;

vi.mock("../../lib/tauri-api", () => {
  return {
    api: {
      agentDashboardSummary: vi.fn(async () => summaryToReturn),
      modelPerfSummary: vi.fn(async () => []),
      // WS4 Storage panel reads stats on every dashboard refresh.
      dbMaintenanceStats: vi.fn(async () => ({
        db_bytes: 1024,
        wal_bytes: 0,
        archive_bytes: 0,
        conversations: 0,
        messages: 0,
        messages_archived: 0,
        agent_audit_rows: 0,
        model_perf_rows: 0,
        agent_session_metrics_rows: 0,
      })),
      dbMaintenanceRun: vi.fn(async () => ({})),
      dbMaintenanceVacuum: vi.fn(async () => ({})),
    },
  };
});
vi.mock("../ClaudeSkillsPanel", () => ({
  ClaudeSkillsPanel: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? (
      <button data-testid="skills-panel" onClick={onClose}>
        skills
      </button>
    ) : null,
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { Dashboard } from "../Dashboard";

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Dashboard", () => {
  it("does not render when closed", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<Dashboard open={false} onClose={() => {}} />);
    });
    // No dashboard root present.
    expect(container.querySelector('[data-testid="dashboard"]')).toBeNull();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders without crashing on empty data", async () => {
    summaryToReturn = emptySummary;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Dashboard open={true} onClose={() => {}} />);
    });
    await flush();

    // Dashboard root is mounted.
    expect(container.querySelector('[data-testid="dashboard"]')).not.toBeNull();
    // Each of the 5 sections is present.
    expect(
      container.querySelector('[data-testid="dashboard-tool-counts"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dashboard-latency"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dashboard-iterations"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dashboard-throughput"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dashboard-approvals"]'),
    ).not.toBeNull();
    // No-data sentinel appears in each empty section.
    const emptyMsgs = container.querySelectorAll(".dashboard-empty");
    expect(emptyMsgs.length).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders populated data without crashing", async () => {
    summaryToReturn = populatedSummary;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Dashboard open={true} onClose={() => {}} />);
    });
    await flush();

    // Tool count bars rendered.
    const bars = container.querySelectorAll(".dashboard-bar-row");
    expect(bars.length).toBe(2);
    // Latency table has both rows.
    const latencyRows = container.querySelectorAll(
      '[data-testid="dashboard-latency"] tbody tr',
    );
    expect(latencyRows.length).toBe(2);
    // Approval pie legend has three entries.
    const pieItems = container.querySelectorAll(".dashboard-pie-legend li");
    expect(pieItems.length).toBe(3);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe("Dashboard charts", () => {
  it("plots only stretches with model time and marks only the capped bar", async () => {
    const [a, b] = populatedSummary.session_metrics;
    summaryToReturn = {
      ...populatedSummary,
      session_metrics: [a, { ...b, ts: a.ts + 86_400_000 }],
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Dashboard open={true} onClose={() => {}} />);
    });
    await flush();
    expect(
      container.querySelectorAll('[data-testid="dashboard-throughput"] circle'),
    ).toHaveLength(2);
    const titles = [
      ...container.querySelectorAll(
        '[data-testid="dashboard-iterations"] title',
      ),
    ].map((t) => t.textContent);
    expect(titles).toContain("4 iter: 1");
    expect(titles.join()).not.toContain("+");
    await act(async () => root.unmount());
    container.remove();
  });
});

describe("Dashboard controls", () => {
  let box: HTMLDivElement;
  let root: Root;
  let api: Record<string, ReturnType<typeof vi.fn>>;
  const at = (id: string) =>
    box.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  const click = async (el: HTMLElement) => {
    expect(el).toBeTruthy();
    await act(async () => el.click());
    await flush();
  };
  const show = async () => {
    await act(async () =>
      root.render(<Dashboard open={true} onClose={() => {}} />),
    );
    await flush();
  };
  const error = () => box.querySelector(".dashboard-error")?.textContent;

  beforeEach(async () => {
    vi.clearAllMocks();
    summaryToReturn = populatedSummary;
    api = (await import("../../lib/tauri-api")).api as unknown as typeof api;
    box = document.body.appendChild(document.createElement("div"));
    root = createRoot(box);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
  });

  it("asks for the time window that was picked", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    await show();
    expect(api.agentDashboardSummary).toHaveBeenLastCalledWith({
      since_ts: 1_800_000_000_000 - 86_400_000,
      until_ts: null,
      limit: 10_000,
    });
    await click(box.querySelector<HTMLInputElement>('input[value="all"]')!);
    expect(api.agentDashboardSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ since_ts: null }),
    );
  });

  it("refreshes every 30 seconds while it can be seen", async () => {
    vi.useFakeTimers();
    await show();
    expect(api.agentDashboardSummary).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(api.agentDashboardSummary).toHaveBeenCalledTimes(2);
    expect(api.dbMaintenanceStats).toHaveBeenCalledTimes(2);
    const visible = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(api.agentDashboardSummary).toHaveBeenCalledTimes(2);
    visible.mockRestore();
    await act(async () =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    expect(api.agentDashboardSummary).toHaveBeenCalledTimes(3);
  });

  it("does not let a slow older answer replace a newer one", async () => {
    let answerFirst: (s: DashboardSummary) => void = () => {};
    api.agentDashboardSummary.mockImplementationOnce(
      () => new Promise((r) => (answerFirst = r)),
    );
    await show();
    await click(box.querySelector<HTMLInputElement>('input[value="7d"]')!);
    expect(box.querySelectorAll(".dashboard-bar-row")).toHaveLength(2);
    await act(async () => answerFirst(emptySummary));
    expect(box.querySelectorAll(".dashboard-bar-row")).toHaveLength(2);
  });

  it("says when the numbers could not be read", async () => {
    api.agentDashboardSummary.mockRejectedValueOnce("db locked");
    await show();
    expect(error()).toBe("db locked");
    await click(box.querySelector<HTMLElement>(".dashboard-refresh")!);
    expect(error()).toBeUndefined();
  });

  it("sorts tool latency by the clicked column, by keyboard too", async () => {
    await show();
    const names = () =>
      [...at("dashboard-latency").querySelectorAll("tbody tr")].map(
        (r) => r.firstElementChild!.textContent,
      );
    const head = (i: number) =>
      at("dashboard-latency").querySelectorAll("th")[i];
    expect(names()).toEqual(["read_file", "run_shell"]);
    await click(head(2));
    expect(names()).toEqual(["run_shell", "read_file"]);
    expect(head(2).getAttribute("aria-sort")).toBe("descending");
    await act(async () => {
      head(2).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(names()).toEqual(["read_file", "run_shell"]);
    await click(head(0));
    expect(head(0).getAttribute("aria-sort")).toBe("ascending");
  });

  it("optimizes at once, and rewrites the database after a confirmation", async () => {
    const report = {
      archive: { rows: 3 },
      caps: { rows: 4 },
      bytes_before: 4096,
      bytes_after: 2048,
      vacuumed: true,
    };
    api.dbMaintenanceVacuum.mockResolvedValueOnce(report);
    api.dbMaintenanceRun.mockRejectedValueOnce("busy");
    await show();
    await click(at("storage-optimize"));
    expect(error()).toBe("Optimize failed: busy");
    await click(at("storage-vacuum"));
    expect(api.dbMaintenanceVacuum).not.toHaveBeenCalled();
    await click(at("storage-vacuum-confirm"));
    expect(at("storage-last-report").textContent).toBe(
      "Last pass: archived 3 · trimmed 4 · 4.0 KB → 2.0 KB (VACUUMed)",
    );
    expect(at("storage-vacuum")).not.toBeNull();
    expect(api.dbMaintenanceStats).toHaveBeenCalledTimes(2);
  });

  it("lists how fast each model was, and opens the skills", async () => {
    api.modelPerfSummary.mockResolvedValueOnce([
      {
        model: "llama3.2:3b",
        backend: "ollama",
        samples: 7,
        avg_tok_per_sec: 41.26,
        avg_ttft_ms: 1500,
        last_ts: 1,
      },
    ]);
    await show();
    expect(
      at("dashboard-model-perf").querySelector("tbody")!.textContent,
    ).toBe("llama3.2:3b41.31.5s7");
    await click(at("dashboard-open-claude-skills"));
    await click(at("skills-panel"));
    expect(at("skills-panel")).toBeNull();
  });
});
