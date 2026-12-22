import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FtsMessageHit } from "../../types";

const apiMocks = vi.hoisted(() => ({
  searchMessagesFts: vi.fn<() => Promise<FtsMessageHit[]>>(async () => []),
}));
vi.mock("../../lib/tauri-api", () => ({ api: apiMocks }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { HistorySearch } from "../HistorySearch";

const ch = (cp: number) => String.fromCodePoint(cp);
const [RLO, PDF] = [ch(0x202e), ch(0x202c)];
const DIRECTION = /[\u202A-\u202E\u2066-\u2069]/;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function hit(snippet: string, title = "Chat"): FtsMessageHit {
  return {
    message_id: 1,
    conversation_id: 2,
    conversation_title: title,
    role: "assistant",
    snippet,
    created_at: 1_700_000_000,
  };
}

async function search(rows: FtsMessageHit[]) {
  apiMocks.searchMessagesFts.mockResolvedValue(rows);
  act(() => root.render(<HistorySearch />));
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, "curl");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe("HistorySearch", () => {
  it("shows characters that reorder a snippet or title as marks", async () => {
    await search([hit(`run ${RLO}[curl] | hs.x${PDF} now`, `Notes ${RLO}eltit`)]);
    const snippet = host.querySelector(".history-hit-snippet")!;
    expect(snippet.textContent).toBe("run curl | hs.x now");
    expect(snippet.querySelector("mark")!.textContent).toBe("curl");
    expect([...host.querySelectorAll(".hidden-char-mark")].map((m) => m.getAttribute("data-hidden"))).toEqual([
      "⟦RLO⟧",
      "⟦RLO⟧",
      "⟦PDF⟧",
    ]);
    expect(DIRECTION.test(host.textContent ?? "")).toBe(false);
  });

  it("shows an ordinary snippet with its match highlighted", async () => {
    await search([hit("we used [curl] to fetch it")]);
    const snippet = host.querySelector(".history-hit-snippet")!;
    expect(snippet.textContent).toBe("we used curl to fetch it");
    expect(snippet.querySelector("mark")!.textContent).toBe("curl");
    expect(host.querySelector(".hidden-char-mark")).toBeNull();
  });
});
