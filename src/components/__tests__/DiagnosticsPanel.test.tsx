import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

// happy-dom's Storage exposes only a getter map; swap in a Map-backed shim
// (same pattern as diagnostics.test.ts) BEFORE importing modules that touch
// localStorage at import-time.
const storeMap = new Map<string, string>();
const fakeStorage: Storage = {
  get length() {
    return storeMap.size;
  },
  clear: () => {
    storeMap.clear();
  },
  getItem: (k: string) =>
    storeMap.has(k) ? (storeMap.get(k) as string) : null,
  setItem: (k: string, v: string) => {
    storeMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    storeMap.delete(k);
  },
  key: (i: number) => Array.from(storeMap.keys())[i] ?? null,
};
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: fakeStorage,
});

const { openExternal } = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => undefined),
}));
vi.mock("../../lib/tauri-api", async (orig) => {
  const real = await orig<typeof import("../../lib/tauri-api")>();
  return { ...real, api: { ...real.api, openExternal } };
});

import { DiagnosticsPanel } from "../DiagnosticsPanel";
import { __resetDiagnosticsForTests, logDiag } from "../../lib/diagnostics";

beforeEach(() => {
  storeMap.clear();
  __resetDiagnosticsForTests();
});

afterEach(() => {
  __resetDiagnosticsForTests();
  storeMap.clear();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("DiagnosticsPanel", () => {
  it("returns null when not open", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<DiagnosticsPanel open={false} onClose={() => {}} />);
    });
    expect(
      container.querySelector('[data-testid="diagnostics-panel"]'),
    ).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders recorded entries with level + source + message", async () => {
    logDiag({
      level: "warn",
      source: "memory-recall",
      message: "vector search failed",
    });
    logDiag({ level: "error", source: "ollama-client", message: "Ollama 500" });
    logDiag({ level: "info", source: "mcp", message: "server restarted" });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<DiagnosticsPanel open={true} onClose={() => {}} />);
    });
    await flush();

    const panel = container.querySelector('[data-testid="diagnostics-panel"]');
    expect(panel).not.toBeNull();

    const rows = container.querySelectorAll('[data-testid="diag-row"]');
    expect(rows.length).toBe(3);

    // Verify all three sources appear in the rendered table. (Per-row order
    // depends on Date.now() timestamps which may collide within a single ms;
    // assert membership rather than position.)
    const sources = Array.from(rows).map((r) => r.getAttribute("data-source"));
    expect(sources.sort()).toEqual(["mcp", "memory-recall", "ollama-client"]);

    const text = container.textContent ?? "";
    expect(text).toContain("vector search failed");
    expect(text).toContain("Ollama 500");
    expect(text).toContain("server restarted");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("filters by level via the level dropdown", async () => {
    logDiag({ level: "warn", source: "a", message: "warn-entry" });
    logDiag({ level: "error", source: "b", message: "error-entry" });
    logDiag({ level: "info", source: "c", message: "info-entry" });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<DiagnosticsPanel open={true} onClose={() => {}} />);
    });
    await flush();

    expect(container.querySelectorAll('[data-testid="diag-row"]').length).toBe(
      3,
    );

    const levelSel = container.querySelector(
      '[data-testid="diag-level"]',
    ) as HTMLSelectElement;
    expect(levelSel).toBeTruthy();
    await act(async () => {
      const proto = Object.getPrototypeOf(levelSel);
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      desc?.set?.call(levelSel, "error");
      levelSel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    const rows = container.querySelectorAll('[data-testid="diag-row"]');
    expect(rows.length).toBe(1);
    expect(rows[0].getAttribute("data-level")).toBe("error");
    expect(rows[0].textContent).toContain("error-entry");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("clear button requires two clicks (arms, then wipes)", async () => {
    logDiag({ level: "warn", source: "wipe", message: "doomed" });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<DiagnosticsPanel open={true} onClose={() => {}} />);
    });
    await flush();

    const clearBtn = container.querySelector(
      '[data-testid="diag-clear"]',
    ) as HTMLButtonElement;
    expect(clearBtn).toBeTruthy();
    expect(clearBtn.textContent).toBe("Clear");
    expect(container.querySelectorAll('[data-testid="diag-row"]').length).toBe(
      1,
    );

    // First click arms.
    await act(async () => {
      clearBtn.click();
    });
    await flush();
    expect(clearBtn.textContent).toContain("Click again to confirm");
    // Entries still present.
    expect(container.querySelectorAll('[data-testid="diag-row"]').length).toBe(
      1,
    );

    // Second click clears.
    await act(async () => {
      clearBtn.click();
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="diag-row"]').length).toBe(
      0,
    );

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe("describeImport", () => {
  it("calls out held prompts and memories awaiting review", async () => {
    const { describeImport } = await import("../diagnostics-panel/describe-import");
    const text = describeImport("/x.json", {
      conversations: 2,
      messages: 5,
      memories: 3,
      memories_pending: 3,
      system_prompts_held: 1,
      hidden_rows_skipped: 4,
      memories_skipped: 0,
    });
    expect(text).toContain("3 memory item(s) are waiting for review");
    expect(text).toContain("1 conversation(s) came with a system prompt");
    expect(text).toContain("4 hidden agent-run row(s)");
    expect(text).not.toContain("tied to a conversation");
  });

  it("opens the issue page through the app, and keeps a chosen source listed after Clear", async () => {
    logDiag({ level: "warn", source: "mcp", message: "one" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<DiagnosticsPanel open={true} onClose={() => {}} />);
    });
    await flush();

    const link = container.querySelector(
      ".diag-report-link",
    ) as HTMLAnchorElement;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(link.href);

    const source = container.querySelector(
      '[data-testid="diag-source"]',
    ) as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )!.set!.call(source, "mcp");
      source.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const clear = container.querySelector(
      '[data-testid="diag-clear"]',
    ) as HTMLButtonElement;
    await act(async () => clear.click());
    await act(async () => clear.click());
    expect(
      container.querySelectorAll('[data-testid="diag-row"]').length,
    ).toBe(0);
    expect(source.value).toBe("mcp");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
