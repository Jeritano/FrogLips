/** The Data, System health and Crash log sections, and copy/sort of the list. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  save: vi.fn(async (): Promise<string | null> => "/tmp/out"),
  open: vi.fn(async (): Promise<string | null> => "/tmp/in.json"),
  api: {
    readCrashLog: vi.fn(async () => ""),
    agentAuditStats: vi.fn(async () => ({})),
    healthSnapshot: vi.fn(async () => [] as unknown[]),
    revealLogDir: vi.fn(async () => undefined),
    backupDatabase: vi.fn(async (_path: string) => undefined),
    exportData: vi.fn(async (_path: string) => undefined),
    exportDiagnosticsBundle: vi.fn(async (_path: string) => undefined),
    importData: vi.fn(async (_path: string) => ({
      conversations: 2,
      messages: 5,
      memories: 0,
      memories_pending: 0,
      system_prompts_held: 0,
      hidden_rows_skipped: 0,
      memories_skipped: 0,
    })),
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: m.save, open: m.open }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "9.9.9" }));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { DiagnosticsPanel } from "../DiagnosticsPanel";
import { __resetDiagnosticsForTests, logDiag } from "../../lib/diagnostics";

let box: HTMLDivElement;
let root: Root;
const at = (id: string) =>
  box.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r));
  });
async function click(id: string) {
  expect(at(id)).not.toBeNull();
  await act(async () => at(id)!.click());
  await settle();
}
async function show() {
  await act(async () =>
    root.render(<DiagnosticsPanel open={true} onClose={() => {}} />),
  );
  await settle();
}
const status = () => at("diag-data-status")?.textContent;

beforeEach(() => {
  __resetDiagnosticsForTests();
  vi.clearAllMocks();
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  __resetDiagnosticsForTests();
});

describe("DiagnosticsPanel data", () => {
  it("writes each kind of file where the user chose, and says so", async () => {
    await show();
    expect(box.querySelector("h2")!.textContent).toContain("v9.9.9");
    for (const [button, write, label, name] of [
      ["backup", m.api.backupDatabase, "Database backup", "backup.db"],
      ["export", m.api.exportData, "Data export", "export.json"],
      [
        "bundle",
        m.api.exportDiagnosticsBundle,
        "Diagnostics bundle",
        "diagnostics.zip",
      ],
    ] as const) {
      await click(`diag-data-${button}`);
      expect(m.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultPath: `froglips-${name}`,
          title: label,
        }),
      );
      expect(write).toHaveBeenCalledWith("/tmp/out");
      expect(status()).toBe(`${label} written to /tmp/out`);
    }
  });

  it("does nothing when the save window is closed, and shows a failed write", async () => {
    await show();
    m.save.mockResolvedValueOnce(null);
    await click("diag-data-backup");
    expect(m.api.backupDatabase).not.toHaveBeenCalled();
    expect(status()).toBeUndefined();
    m.api.backupDatabase.mockRejectedValueOnce(new Error("disk full"));
    await click("diag-data-backup");
    expect(status()).toBe("Database backup failed: disk full");
    expect(at("diag-data-backup")!.disabled).toBe(false);
  });

  it("locks the data buttons while one is at work", async () => {
    let done = () => {};
    m.api.exportData.mockImplementationOnce(
      () => new Promise((r) => (done = () => r(undefined))),
    );
    await show();
    await click("diag-data-export");
    for (const b of ["backup", "export", "import", "bundle"])
      expect(at(`diag-data-${b}`)!.disabled).toBe(true);
    await act(async () => done());
    expect(at("diag-data-backup")!.disabled).toBe(false);
  });

  it("imports after a second click only", async () => {
    await show();
    await click("diag-data-import");
    expect(m.open).not.toHaveBeenCalled();
    expect(at("diag-data-import")!.textContent).toBe("Click again to confirm");
    await click("diag-data-import");
    expect(m.api.importData).toHaveBeenCalledWith("/tmp/in.json");
    expect(status()).toContain("Imported 2 conversation(s), 5 message(s)");
  });

  it("shows the crash log, reads it again, and says when it cannot", async () => {
    m.api.readCrashLog.mockResolvedValueOnce("panic at line 3");
    await show();
    expect(at("diag-crash-log")!.textContent).toBe("panic at line 3");
    m.api.readCrashLog.mockRejectedValueOnce(new Error("no access"));
    await click("diag-crash-refresh");
    expect(at("diag-crash-log")).toBeNull();
    expect(at("diag-crash-empty")).not.toBeNull();
    expect(at("diag-crash-note")!.textContent).toBe(
      "Crash log unavailable: no access",
    );
    m.api.revealLogDir.mockRejectedValueOnce(new Error("no Finder"));
    await click("diag-reveal-logs");
    expect(status()).toBe("Open log folder failed: no Finder");
  });

  it("lists only the parts that are not well", async () => {
    m.api.healthSnapshot.mockResolvedValueOnce([
      { name: "mcp", state: "ok", reason: "", since: 1 },
      { name: "tools", state: "degraded", reason: "many fail", since: 1 },
      { name: "db", state: "failed", reason: "locked", since: 1 },
    ]);
    await show();
    const rows = [...box.querySelectorAll('[data-testid="diag-health-row"]')];
    expect(rows.map((r) => r.textContent)).toEqual([
      "toolsdegradedmany fail",
      "dbfailedlocked",
    ]);
    await click("diag-health-refresh");
    expect(at("diag-health")).toBeNull();
  });

  it("sorts by time and copies the newest entries first", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1000);
    logDiag({ level: "warn", source: "a", message: "older", detail: { x: 1 } });
    now.mockReturnValue(2000);
    logDiag({ level: "warn", source: "b", message: "newer" });
    now.mockRestore();
    await show();
    const sources = () =>
      [...box.querySelectorAll('[data-testid="diag-row"]')].map((r) =>
        r.getAttribute("data-source"),
      );
    expect(sources()).toEqual(["b", "a"]);
    expect(box.querySelector(".diag-detail")!.textContent).toContain('"x": 1');
    await click("diag-sort");
    expect(sources()).toEqual(["a", "b"]);
    await click("diag-copy");
    expect(at("diag-copy-status")!.textContent).toBe("Copied 2 entries");
    const copied = JSON.parse(writeText.mock.calls[0][0]) as {
      source: string;
    }[];
    expect(copied.map((e) => e.source)).toEqual(["b", "a"]);
  });

  it("says when nothing could be copied and leaves no text box behind", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => Promise.reject("blocked")) },
    });
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refused = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: refused,
    });
    logDiag({ level: "warn", source: "a", message: "m" });
    await show();
    await click("diag-copy");
    expect(refused).toHaveBeenCalledWith("copy");
    expect(at("diag-copy-status")!.textContent).toContain("Copy failed");
    expect(document.querySelector("textarea")).toBeNull();
    said.mockRestore();
  });
});
