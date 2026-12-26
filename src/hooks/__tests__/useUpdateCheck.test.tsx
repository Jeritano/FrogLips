import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const checkForUpdate = vi.fn(async () => ({
  version: "9.9.9",
  install: async () => {},
}));
vi.mock("../../lib/updater", () => ({ checkForUpdate: () => checkForUpdate() }));
vi.mock("../../lib/tauri-api", () => ({
  api: { settingsGet: vi.fn(async () => ({})) },
}));

import { useUpdateCheck } from "../useUpdateCheck";

// This environment has no localStorage of its own.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

let root: Root;
let seen: string | undefined;
function Harness() {
  seen = useUpdateCheck()?.version;
  return null;
}
async function launch() {
  seen = undefined;
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Harness />));
  await act(() => vi.advanceTimersByTimeAsync(90_000));
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useUpdateCheck", () => {
  it("shows a waiting update again after a quick relaunch", async () => {
    await launch();
    expect(seen).toBe("9.9.9");
    act(() => root.unmount());
    await launch();
    expect(seen).toBe("9.9.9");
  });
});
