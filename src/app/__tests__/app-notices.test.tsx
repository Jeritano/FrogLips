import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  backend,
  button,
  click,
  dialog,
  fire,
  id,
  mountApp,
  q,
  resetApp,
  settle,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";

const relaunch = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));

beforeEach(resetApp);
afterEach(async () => {
  await unmountApp();
  vi.useRealTimers();
});

describe("database notice", () => {
  const notice = () => id("db-startup-banner");

  it("is absent when the database is fine", async () => {
    await mountApp();
    expect(notice()).toBeNull();
  });

  it("says a damaged database was set aside, until dismissed", async () => {
    h.api.dbRecoveryNotice.mockResolvedValue("/data/db.corrupt");
    await mountApp();
    expect(notice()!.dataset.kind).toBe("recovered");
    expect(notice()!.getAttribute("role")).toBe("alert");
    expect(notice()!.textContent).toContain("Database recovered.");
    expect(notice()!.textContent).toContain("/data/db.corrupt");
    await click(id("db-startup-banner-dismiss"));
    expect(notice()).toBeNull();
  });

  it("says first that there is no database at all", async () => {
    h.api.dbUnavailableNotice.mockResolvedValue("disk full");
    h.api.dbRecoveryNotice.mockResolvedValue("/data/db.corrupt");
    await mountApp();
    expect(notice()!.dataset.kind).toBe("unavailable");
    expect(notice()!.textContent).toContain("Database unavailable.");
    expect(notice()!.textContent).toContain("disk full");
    expect(h.api.dbRecoveryNotice).not.toHaveBeenCalled();
  });
});

describe("health and memory", () => {
  const pill = () => id("health-degraded-pill");
  const bad = (name: string) => ({ name, state: "failed", reason: "gone" });

  it("shows which parts have trouble, opens Diagnostics, and goes when they recover", async () => {
    h.api.healthSnapshot.mockResolvedValue([
      { name: "mcp", state: "ok", reason: "" },
      bad("backend"),
    ]);
    await mountApp();
    expect(pill()!.textContent).toBe(" Degraded");
    expect(pill()!.title).toBe("backend: failed — gone");
    expect(pill()!.getAttribute("aria-label")).toBe(
      "1 subsystem degraded — open Diagnostics",
    );

    h.api.healthSnapshot.mockResolvedValue([bad("backend"), bad("mcp")]);
    await backend("app-diagnostics", { level: "warn", message: "x" });
    expect(pill()!.textContent).toBe(" Degraded (2)");
    expect(pill()!.getAttribute("aria-label")).toContain("2 subsystems");
    await click(pill());
    expect(dialog("Diagnostics")).not.toBeNull();

    h.api.healthSnapshot.mockResolvedValue([]);
    await backend("app-diagnostics", { level: "info", message: "x" });
    expect(pill()).toBeNull();
  });

  it("warns about memory pressure on every page, only while there is any", async () => {
    await mountApp();
    const chip = () => id("ram-chip");
    expect(chip()).toBeNull();
    await unmountApp();
    vi.useFakeTimers();
    h.api.ramPressure.mockResolvedValue([2, 0, 0]);
    await mountApp();
    expect(chip()!.textContent).toBe("RAM high");
    expect(chip()!.className).toBe("ram-chip");
    await click(id("view-tab-mcp"));
    h.api.ramPressure.mockResolvedValue([4, 0, 0]);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(chip()!.textContent).toBe("RAM critical");
    expect(chip()!.className).toBe("ram-chip critical");
    h.api.ramPressure.mockResolvedValue([1, 0, 0]);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(chip()).toBeNull();
  });
});

describe("update notice", () => {
  const toast = () => q(".toast-stack .toast");

  beforeEach(async () => {
    relaunch.mockClear();
    vi.useFakeTimers();
    h.api.appUpdateCheck = vi.fn(async () => ({ version: "9.9.9" }));
    await mountApp();
    expect(toast()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    await settle();
    expect(toast()!.textContent).toContain("Update available — v9.9.9");
  });

  it("goes away when dismissed", async () => {
    await click(q('[aria-label="Dismiss notification"]'));
    expect(toast()).toBeNull();
    expect(h.api.appUpdateInstall).toBeUndefined();
  });

  it("stays up while it installs, then restarts the app", async () => {
    let done = () => {};
    h.api.appUpdateInstall = vi.fn(() => new Promise<void>((r) => (done = r)));
    await click(button("Update & restart"));
    expect(h.api.appUpdateInstall.mock.calls).toEqual([["9.9.9"]]);
    expect(toast()!.textContent).toContain("Updating to v9.9.9…");
    expect(button("Update & restart")).toBeUndefined();
    done();
    await settle();
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
  });

  it("says why an install failed and offers it again", async () => {
    h.api.appUpdateInstall = vi.fn(async () => {
      throw "no network";
    });
    await click(button("Update & restart"));
    expect(id("error-bar")!.textContent).toContain("Update failed: no network");
    expect(button("Update & restart")).toBeDefined();
  });

  it("offers it again even if it was dismissed while installing", async () => {
    let fail = (_: unknown) => {};
    h.api.appUpdateInstall = vi.fn(
      () => new Promise<void>((_, r) => (fail = r)),
    );
    await click(button("Update & restart"));
    await click(q('[aria-label="Dismiss notification"]'));
    expect(toast()).toBeNull();
    fail("no network");
    await settle();
    expect(button("Update & restart")).toBeDefined();
  });
});

describe("sidebar", () => {
  const app = () => id("app-ready")!;
  const handle = () => q(".sidebar-resize-handle");
  const width = () => app().style.getPropertyValue("--left-sidebar-w");
  const mouse = (type: string, clientX: number) =>
    new MouseEvent(type, { bubbles: true, cancelable: true, clientX });

  it("collapses and comes back", async () => {
    await mountApp();
    const toggle = () => q(".topbar-collapse")!;
    expect(app().dataset.sidebarCollapsed).toBeUndefined();
    await click(toggle());
    expect(app().dataset.sidebarCollapsed).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(handle()).toBeNull();
    await click(toggle());
    expect(app().dataset.sidebarCollapsed).toBeUndefined();
    expect(handle()).not.toBeNull();
  });

  it("follows the drag between its limits and keeps the width for next time", async () => {
    await mountApp();
    expect(width()).toBe("208px");
    await fire(handle()!, mouse("mousedown", 200));
    expect(document.body.style.cursor).toBe("col-resize");
    await fire(window, mouse("mousemove", 260));
    expect(width()).toBe("268px");
    await fire(window, mouse("mousemove", 2000));
    expect(width()).toBe("420px");
    await fire(window, mouse("mousemove", 0));
    expect(width()).toBe("160px");
    await fire(window, mouse("mousemove", 242));
    await fire(window, mouse("mouseup", 242));
    expect(document.body.style.cursor).toBe("");
    await fire(window, mouse("mousemove", 300));
    expect(width()).toBe("250px");

    await unmountApp();
    await mountApp();
    expect(width()).toBe("250px");
    // The next drag goes on from there.
    await fire(handle()!, mouse("mousedown", 100));
    await fire(window, mouse("mousemove", 110));
    expect(width()).toBe("260px");
    await fire(window, mouse("mouseup", 110));
  });
});
