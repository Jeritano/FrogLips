// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const healthSnapshot = vi.hoisted(() => vi.fn());
vi.mock("../../lib/tauri-api", () => ({ api: { healthSnapshot } }));
vi.mock("../useTauriEvent", () => ({ useTauriEvent: vi.fn() }));

import { useDegradedHealth } from "../useDegradedHealth";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.useRealTimers());

it("redraws only when a subsystem changes", async () => {
  vi.useFakeTimers();
  const rows = (state: string) => [
    { subsystem: "mcp", state, reason: "" },
    { subsystem: "backend", state: "ok", reason: "" },
  ];
  healthSnapshot.mockImplementation(async () => rows("degraded"));
  let draws = 0;
  let seen: unknown[] = [];
  function Probe() {
    seen = useDegradedHealth();
    useEffect(() => void draws++);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  expect(seen).toHaveLength(1);
  const before = draws;
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(healthSnapshot.mock.calls.length).toBeGreaterThan(3);
  expect(draws).toBe(before);

  healthSnapshot.mockImplementation(async () => rows("ok"));
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(seen).toEqual([]);
  act(() => root.unmount());
});
