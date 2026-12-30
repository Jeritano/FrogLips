/** "Next run" in the schedule picker stays right while the editor is open. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { SchedulePicker } from "../card-form/SchedulePicker";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
const at = (day: number, hour: number, min = 0, sec = 0) =>
  new Date(2027, 0, day, hour, min, sec);
const shows = (when: Date) => `Next run: ${when.toLocaleString()}`;
const next = () =>
  box.querySelector('[data-testid="wf-sched-next"]')?.textContent ?? null;
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const open = (schedule: string, now: Date) => {
  vi.setSystemTime(now);
  return act(async () =>
    root.render(
      <SchedulePicker schedule={schedule} error={null} onChange={() => {}} />,
    ),
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
});

it("shows the time after the one that has passed", async () => {
  await open("daily 09:00", at(4, 8, 59, 30));
  expect(next()).toBe(shows(at(4, 9)));
  await pass(29_000);
  expect(next()).toBe(shows(at(4, 9)));
  // One wait for the shown time, not a look every so often.
  expect(vi.getTimerCount()).toBe(1);
  await pass(1_000);
  expect(next()).toBe(shows(at(5, 9)));
  await pass(24 * 3_600_000);
  expect(next()).toBe(shows(at(6, 9)));
  await act(async () => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
});

it("moves an interval on by one step", async () => {
  await open("every 30m", at(4, 10));
  await pass(20 * 60_000);
  expect(next()).toBe(shows(at(4, 10, 30)));
  await pass(10 * 60_000);
  expect(next()).toBe(shows(at(4, 11)));
});

it("waits for a date weeks away, then says that it has passed", async () => {
  await open("at 2027-02-20T09:00", at(1, 9));
  await pass(49 * 86_400_000);
  expect(next()).toBe(shows(new Date(2027, 1, 20, 9)));
  expect(box.textContent).not.toContain("is in the past");
  await pass(86_400_000);
  expect(next()).toBeNull();
  expect(box.textContent).toContain("That date/time is in the past");
});

it("is right again when the Mac wakes after it", async () => {
  await open("daily 09:00", at(4, 8));
  // Timers stand still while the Mac sleeps; the clock does not.
  vi.setSystemTime(at(4, 12));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(next()).toBe(shows(at(5, 9)));
});
