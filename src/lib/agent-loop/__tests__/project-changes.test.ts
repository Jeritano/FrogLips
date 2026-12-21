// The record of unasked project changes, shared by every window through
// stored settings and kept across restarts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ProjectChanges = typeof import("../project-changes");

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

/** A fresh copy of the module, as another window or a restart loads it. */
async function freshWindow(): Promise<ProjectChanges> {
  vi.resetModules();
  return import("../project-changes");
}

describe("unasked project changes", () => {
  let store: Storage;
  beforeEach(() => {
    store = memoryStorage();
    vi.stubGlobal("localStorage", store);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("are kept across a restart", async () => {
    const before = await freshWindow();
    before.noteUnaskedChange("/w/p");
    const after = await freshWindow();
    expect(after.changedSinceApproved("/w/p", "npm test")).toBe(true);
    expect(after.changedSinceApproved("/w/other", "npm test")).toBe(false);
  });

  it("made in one window count at once in a window already open", async () => {
    const main = await freshWindow();
    expect(main.changedSinceApproved("/w/p", "npm test")).toBe(false);
    const detached = await freshWindow();
    detached.noteUnaskedChange("/w/p");
    expect(main.changedSinceApproved("/w/p", "npm test")).toBe(true);
  });

  it("one window's save does not drop another window's project", async () => {
    const main = await freshWindow();
    main.changedSinceApproved("/w/q", "npm test");
    const detached = await freshWindow();
    detached.noteUnaskedChange("/w/p");
    main.noteUnaskedChange("/w/q");
    detached.noteCommandApproved("/w/q", "make");
    const later = await freshWindow();
    expect(later.changedSinceApproved("/w/p", "npm test")).toBe(true);
    expect(later.changedSinceApproved("/w/q", "npm test")).toBe(true);
    expect(later.changedSinceApproved("/w/q", "make")).toBe(false);
  });

  it("a command approved again in another window counts here", async () => {
    const main = await freshWindow();
    main.noteUnaskedChange("/w/p");
    const detached = await freshWindow();
    detached.noteCommandApproved("/w/p", "npm test");
    expect(main.changedSinceApproved("/w/p", "npm test")).toBe(false);
    expect(main.changedSinceApproved("/w/p", "cargo build")).toBe(true);
  });

  it("a change still counts here when the store cannot be written", async () => {
    const main = await freshWindow();
    store.setItem = () => {
      throw new Error("full");
    };
    main.noteUnaskedChange("/w/p");
    expect(main.changedSinceApproved("/w/p", "npm test")).toBe(true);
  });
});
