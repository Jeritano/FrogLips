/** Clearing the box drops the search that was running. */
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

const m = vi.hoisted(() => ({ answer: (_: unknown[]) => {} }));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    searchMessagesFts: () => new Promise((r) => (m.answer = r)),
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { HistorySearch } from "../HistorySearch";

describe("HistorySearch", () => {
  it("waits for an answer before 'No matches', and ignores one for a cleared box", async () => {
    vi.useFakeTimers();
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    await act(async () => root.render(<HistorySearch />));
    const input = box.querySelector("input")!;
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("frog");
    expect(box.textContent).not.toContain("No matches");
    await act(async () => vi.advanceTimersByTime(300));
    await type("");
    expect(box.querySelector(".history-search-busy")).toBeNull();
    await act(async () =>
      m.answer([
        {
          message_id: 1,
          conversation_id: 1,
          conversation_title: "old hit",
          role: "user",
          created_at: 0,
          snippet: "[frog]",
        },
      ]),
    );
    expect(box.textContent).not.toContain("old hit");
    await type("toad");
    await act(async () => vi.advanceTimersByTime(300));
    await act(async () => m.answer([]));
    expect(box.textContent).toContain("No matches");
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
  });
});
