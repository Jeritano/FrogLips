/** What a user does in the memory panel: review, move, delete and save. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Memory, MemoryScope } from "../../types";

const m = vi.hoisted(() => ({
  api: {
    listMemories: vi.fn(),
    deleteMemory: vi.fn(async () => {}),
    updateMemoryStatus: vi.fn(async () => {}),
    memorySetContext: vi.fn(async () => {}),
  },
  client: {
    embed: vi.fn(),
    getMemoryMode: vi.fn(() => "manual"),
    setMemoryMode: vi.fn(),
    promoteMemory: vi.fn(async () => {}),
    demoteMemory: vi.fn(async () => {}),
    saveMemory: vi.fn(async () => {}),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));
vi.mock("../../lib/memory-client", () => m.client);

import { MemoryPanel } from "../MemoryPanel";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const memory = (
  id: number,
  scope: MemoryScope,
  over: Partial<Memory> = {},
): Memory => ({
  id,
  content: `memory ${id}`,
  conversation_id: null,
  source_msg_id: null,
  tags: "",
  status: "active",
  created_at: id,
  last_used_at: null,
  scope,
  project_root: null,
  ...over,
});

let active: Memory[];
let pending: Memory[];
let root: Root;
let box: HTMLElement;
const byId = <T extends HTMLElement>(id: string) =>
  box.querySelector<T>(`[data-testid="${id}"]`);
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const inRow = (id: number, selector: string) =>
  byId(`memory-item-${id}`)!.querySelector<HTMLButtonElement>(selector)!;
const tab = (name: string) =>
  [...box.querySelectorAll(".memory-tab")].find((t) =>
    t.textContent!.startsWith(name),
  )!;
const alert = () => box.querySelector('[role="alert"]')?.textContent ?? "";
async function put(el: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(el),
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}
const draw = (props: ComponentProps<typeof MemoryPanel> = {}) =>
  act(async () =>
    root.render(
      <MemoryPanel
        startOpen
        workspaceRoot="/w"
        conversationId={42}
        {...props}
      />,
    ),
  );

beforeEach(() => {
  vi.clearAllMocks();
  active = [memory(1, "global"), memory(2, "project"), memory(3, "conversation")];
  pending = [memory(9, "global", { content: "wait\u200bing" })];
  m.api.listMemories.mockImplementation(async (status: string) =>
    status === "pending" ? pending : active,
  );
  m.client.embed.mockResolvedValue([0.5]);
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("MemoryPanel lists", () => {
  it("counts what is there while folded, and again after a change", async () => {
    await draw({ startOpen: false, refreshToken: 1 });
    expect(byId("memory-body")).toBeNull();
    const count = () => box.querySelector(".memory-count")!.textContent;
    expect(count()).toBe("3 · 1!");
    expect(m.api.listMemories).toHaveBeenCalledWith("active", "/w", 42);
    active = [];
    pending = [];
    await draw({ startOpen: false, refreshToken: 2 });
    expect(count()).toBe("0");
  });

  it("an older answer does not replace a newer one", async () => {
    let slow!: (rows: Memory[]) => void;
    m.api.listMemories.mockImplementationOnce(
      () => new Promise((r) => (slow = r)),
    );
    await draw();
    await draw({ conversationId: 43 });
    expect(byId("memory-item-1")).not.toBeNull();
    await act(async () => slow([]));
    expect(byId("memory-item-1")).not.toBeNull();
  });

  it("says what an empty list means", async () => {
    active = [memory(1, "global")];
    pending = [];
    await draw();
    await click(byId("scope-chip-project")!);
    expect(byId("memory-empty-active")!.textContent).toContain(
      "No memories at this scope",
    );
    await click(tab("Inbox"));
    expect(byId("memory-empty-pending")!.textContent).toContain("Inbox empty");
  });
});

describe("MemoryPanel actions", () => {
  it("approves a waiting memory with what recall needs to find it", async () => {
    await draw();
    await click(tab("Inbox"));
    await click(inRow(9, ".approve"));
    expect(m.client.embed).toHaveBeenCalledWith("waiting");
    expect(m.api.updateMemoryStatus).toHaveBeenCalledWith(9, "active", [0.5]);
    m.client.embed.mockRejectedValueOnce("no embedder");
    await click(inRow(9, ".approve"));
    expect(m.api.updateMemoryStatus).toHaveBeenLastCalledWith(
      9,
      "active",
      null,
    );
  });

  it("rejects one, and says why it could not", async () => {
    await draw();
    await click(tab("Inbox"));
    m.api.deleteMemory.mockRejectedValueOnce("locked");
    await click(inRow(9, ".reject"));
    expect(alert()).toContain("Reject failed: locked");
    pending = [];
    m.api.deleteMemory.mockResolvedValueOnce(undefined);
    await click(byId("memory-item-9")!.querySelector(".reject")!);
    expect(alert()).toBe("");
    expect(byId("memory-item-9")).toBeNull();
  });

  it("deletes only on the second click", async () => {
    await draw();
    await click(inRow(1, ".delete"));
    expect(m.api.deleteMemory).not.toHaveBeenCalled();
    expect(inRow(1, ".delete").textContent).toBe("Click again to confirm");
    expect(inRow(2, ".delete").textContent).toBe("");
    await click(inRow(1, ".delete"));
    expect(m.api.deleteMemory).toHaveBeenCalledWith(1);
  });

  it("moves a memory down with what the narrower scope needs", async () => {
    await draw();
    expect(inRow(1, ".promote").disabled).toBe(true);
    expect(inRow(3, ".demote").disabled).toBe(true);
    await click(inRow(1, ".demote"));
    expect(m.api.memorySetContext).toHaveBeenLastCalledWith(1, "/w", null);
    expect(m.client.demoteMemory).toHaveBeenLastCalledWith(1);
    await click(inRow(2, ".demote"));
    expect(m.api.memorySetContext).toHaveBeenLastCalledWith(2, null, 42);
    expect(m.client.demoteMemory).toHaveBeenLastCalledWith(2);
  });
});

describe("MemoryPanel saving", () => {
  const input = () => byId<HTMLInputElement>("memory-new-input")!;
  const scope = () => byId<HTMLSelectElement>("memory-new-scope")!;

  it("saves for this chat, this project or everywhere", async () => {
    await draw();
    await put(input(), "  likes tea ");
    await put(scope(), "conversation");
    await act(async () => {
      input().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(m.client.saveMemory).toHaveBeenLastCalledWith({
      content: "likes tea",
      conversationId: 42,
      scope: "conversation",
      projectRoot: null,
      tags: "manual",
    });
    expect(input().value).toBe("");
    await put(input(), "uses tabs");
    await put(scope(), "project");
    await click(byId("memory-new-save")!);
    expect(m.client.saveMemory).toHaveBeenLastCalledWith({
      content: "uses tabs",
      conversationId: null,
      scope: "project",
      projectRoot: "/w",
      tags: "manual",
    });
  });

  it("asks for a folder or a chat when there is none", async () => {
    await draw();
    await put(input(), "x");
    await put(scope(), "project");
    await draw({ workspaceRoot: null, conversationId: null });
    await click(byId("memory-new-save")!);
    expect(alert()).toContain("Project scope needs an active workspace.");
    expect(scope().textContent).toContain("(set workspace)");
    expect(scope().textContent).toContain("(open a chat)");
    expect(m.client.saveMemory).not.toHaveBeenCalled();
  });

  it("keeps the text when saving fails and when the panel is folded", async () => {
    await draw();
    m.client.saveMemory.mockRejectedValueOnce("disk full");
    await put(input(), "x");
    await click(byId("memory-new-save")!);
    expect(alert()).toContain("Save failed: disk full");
    await click(byId("memories-toggle")!);
    await click(byId("memories-toggle")!);
    expect(input().value).toBe("x");
  });
});

describe("MemoryPanel mode", () => {
  it("is kept and explained", async () => {
    await draw();
    const mode = box.querySelector<HTMLSelectElement>(".memory-mode-row select")!;
    expect(mode.value).toBe("manual");
    await put(mode, "queue");
    expect(m.client.setMemoryMode).toHaveBeenCalledWith("queue");
    expect(byId("memory-mode-desc")!.textContent).toBe(
      "Auto-extracts into a queue you approve.",
    );
  });
});
