import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { abortable } from "../tauri-api";

describe("abortable", () => {
  it("passes the result through when nothing aborts", async () => {
    const ctrl = new AbortController();
    await expect(abortable(Promise.resolve(7), ctrl.signal)).resolves.toBe(7);
  });

  it("rejects as soon as the signal aborts", async () => {
    const ctrl = new AbortController();
    const p = abortable(new Promise(() => {}), ctrl.signal);
    ctrl.abort();
    await expect(p).rejects.toThrow(/abort/i);
  });

  it("rejects at once for a signal that already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(abortable(Promise.resolve(1), ctrl.signal)).rejects.toThrow(
      /abort/i,
    );
  });
});
