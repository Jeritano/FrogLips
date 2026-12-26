import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type { Conversation } from "../../types";

let rows: Conversation[] = [];
const deleteConversation = vi.fn(async (id: number) => {
  rows = rows.filter((c) => c.id !== id);
});
const listConversations = vi.fn(async () => rows);
vi.mock("../../lib/tauri-api", () => ({
  api: {
    deleteConversation: (id: number) => deleteConversation(id),
    listConversations: () => listConversations(),
    searchMessages: vi.fn(async () => []),
  },
}));

import {
  useConversations,
  type UseConversationsResult,
} from "../useConversations";

// This environment has no localStorage of its own.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

const conv = (id: number, created_at = id): Conversation => ({
  id,
  title: `c${id}`,
  model: null,
  created_at,
});

let root: Root | null = null;
let hook: UseConversationsResult;

function Harness() {
  hook = useConversations({ current: null, setCurrent: vi.fn(), setErr: vi.fn() });
  return null;
}
async function mount() {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Harness />));
}
/** A quit: the window goes away without React unmounting. */
function quit() {
  root = null;
  vi.clearAllTimers();
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  rows = [conv(1), conv(2)];
  deleteConversation.mockClear();
  listConversations.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

describe("useConversations delete", () => {
  it("finishes on the next launch when the app quit in the undo window", async () => {
    await mount();
    await act(() => hook.refreshConversations());
    act(() => hook.deleteConv(1));
    quit();
    await mount();
    expect(deleteConversation.mock.calls).toEqual([[1]]);
    expect(hook.conversations.map((c) => c.id)).toEqual([2]);
  });

  it("does not finish an undone delete, nor delete a different chat with that id", async () => {
    await mount();
    await act(() => hook.refreshConversations());
    act(() => hook.deleteConv(1));
    act(() => hook.undoDelete());
    act(() => hook.deleteConv(2));
    quit();
    rows = [conv(1), conv(2, 99)];
    await mount();
    expect(deleteConversation).not.toHaveBeenCalled();
  });

  it("drops the row before the delete has answered", async () => {
    await mount();
    await act(() => hook.refreshConversations());
    deleteConversation.mockImplementationOnce(() => new Promise(() => {}));
    act(() => hook.deleteConv(1));
    act(() => void vi.advanceTimersByTime(5000));
    expect(hook.filteredConversations.map((c) => c.id)).toEqual([2]);
  });
});
