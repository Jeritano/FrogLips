import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  backend,
  button,
  chats,
  click,
  conv,
  fire,
  id,
  mountApp,
  press,
  q,
  resetApp,
  rightClick,
  rows,
  settle,
  titles,
  type,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";

beforeEach(resetApp);
afterEach(async () => {
  await unmountApp();
  vi.useRealTimers();
});

const menu = () => id("conv-context-menu");
const toast = () => q(".toast-stack .toast");
const search = () => q<HTMLInputElement>(".conv-search");
const doubleClick = (el: Element) =>
  fire(el, new MouseEvent("dblclick", { bubbles: true }));
/** Leaves the field the way a click elsewhere does. */
const leave = (el: Element | null) =>
  fire(el!, new FocusEvent("focusout", { bubbles: true }));

describe("conversation list", () => {
  it("says when there is nothing to list, and when nothing matches", async () => {
    await mountApp();
    expect(id("conv-list-empty")!.textContent).toContain("No conversations yet");
    chats.rows = [conv(1)];
    await backend("conversation-updated", 1);
    await type(search(), "zebra");
    expect(id("conv-list-empty")!.textContent).toContain("No matches");
    await type(search(), "chat 1");
    expect(titles()).toEqual(["Chat 1"]);
  });

  it("lists branches under their chat and marks pinned chats and tags", async () => {
    chats.rows = [
      conv(1, { pinned: true, tags: '["work","urgent"]' }),
      conv(2),
      conv(3, { parent_conv_id: 1 }),
    ];
    await mountApp();
    expect(titles()).toEqual(["Chat 1", "Chat 3", "Chat 2"]);
    const [first, branch, last] = rows();
    expect(first.dataset.pinned).toBe("true");
    expect(first.querySelector(".conv-pin-dot")).not.toBeNull();
    expect(
      Array.from(first.querySelectorAll(".conv-tag-chip"), (t) => t.textContent),
    ).toEqual(["work", "urgent"]);
    expect(branch.dataset.depth).toBe("1");
    expect(branch.style.paddingLeft).toBe("22px");
    expect(branch.querySelector(".conv-branch-marker")).not.toBeNull();
    expect(last.style.paddingLeft).toBe("");
  });

  it("opens the clicked chat, from any page", async () => {
    chats.rows = [conv(1), conv(2)];
    await mountApp();
    await click(id("view-tab-mcp"));
    await click(rows()[1]);
    expect(h.props.chat.active).toBe(true);
    expect(h.props.chat.conversation).toMatchObject({ id: 2 });
    expect(rows().map((r) => r.classList.contains("active"))).toEqual([
      false,
      true,
    ]);
  });
});

describe("rename", () => {
  const field = () => q<HTMLInputElement>(".conv-rename");

  beforeEach(async () => {
    chats.rows = [conv(1), conv(2)];
    await mountApp();
  });

  it("renames on double click: Enter saves, Escape does not", async () => {
    await doubleClick(rows()[0]);
    expect(document.activeElement).toBe(field());
    await type(field(), "Boats");
    await press("Enter", {}, field()!);
    expect(h.api.renameConversation.mock.calls).toEqual([[1, "Boats"]]);
    expect(titles()).toEqual(["Boats", "Chat 2"]);

    await doubleClick(rows()[1]);
    await type(field(), "Trains");
    await press("Escape", {}, field()!);
    expect(field()).toBeNull();
    expect(titles()).toEqual(["Boats", "Chat 2"]);
    expect(h.api.renameConversation).toHaveBeenCalledTimes(1);
  });

  it("saves on leaving the field, and the row does not open meanwhile", async () => {
    await doubleClick(rows()[0]);
    await click(rows()[0]);
    await click(field());
    expect(h.props.chat.conversation).toBeNull();
    await rightClick(rows()[0]);
    expect(menu()).toBeNull();
    await type(field(), "Boats");
    await leave(field());
    expect(titles()).toEqual(["Boats", "Chat 2"]);
  });

  it("shows why a rename failed", async () => {
    h.api.renameConversation.mockRejectedValue("locked");
    await doubleClick(rows()[0]);
    await type(field(), "Boats");
    await press("Enter", {}, field()!);
    expect(id("error-bar")!.textContent).toContain("Rename failed: locked");
  });
});

describe("row menu", () => {
  beforeEach(() => {
    chats.rows = [conv(1), conv(2, { pinned: true })];
  });

  it("opens on right click, inside the window, and closes on a click elsewhere", async () => {
    await mountApp();
    const size = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 200, height: 150 } as DOMRect);
    try {
      await rightClick(rows()[0], 40, 60);
      expect(menu()!.style.cssText).toContain("top: 60px; left: 40px");
      expect(menu()!.style.visibility).toBe("visible");
      await click(id("conv-context-backdrop"));
      expect(menu()).toBeNull();

      // At the edge it moves back in, 8px from the border.
      await rightClick(rows()[0], window.innerWidth - 5, window.innerHeight - 5);
      expect(menu()!.style.left).toBe(`${window.innerWidth - 208}px`);
      expect(menu()!.style.top).toBe(`${window.innerHeight - 158}px`);
      await rightClick(id("conv-context-backdrop")!);
      expect(menu()).toBeNull();

      await rightClick(rows()[0]);
      await press("Escape");
      expect(menu()).toBeNull();
    } finally {
      size.mockRestore();
    }
  });

  it("pins and unpins", async () => {
    await mountApp();
    await rightClick(rows()[0]);
    expect(id("ctx-pin")!.textContent).toContain("Pin");
    await click(id("ctx-pin"));
    expect(menu()).toBeNull();
    expect(h.api.setConversationPinned.mock.calls).toEqual([[1, true]]);
    expect(rows()[0].dataset.pinned).toBe("true");

    await rightClick(rows()[1]);
    expect(id("ctx-pin")!.textContent).toContain("Unpin");
    await click(id("ctx-pin"));
    expect(h.api.setConversationPinned.mock.lastCall).toEqual([2, false]);
    expect(rows()[1].dataset.pinned).toBeUndefined();
    // The menu's clicks never reach the row under it.
    expect(h.props.chat.conversation).toBeNull();
  });

  it("edits tags: Enter saves, Escape does not, and a tag opens them again", async () => {
    await mountApp();
    const field = () => q<HTMLInputElement>(".conv-tag-input");
    await rightClick(rows()[0]);
    await click(id("ctx-tag"));
    expect(menu()).toBeNull();
    await type(field(), "work, urgent");
    await press("Enter", {}, field()!);
    expect(h.api.setConversationTags.mock.calls).toEqual([
      [1, '["work","urgent"]'],
    ]);
    expect(rows()[0].querySelectorAll(".conv-tag-chip")).toHaveLength(2);

    await click(q(".conv-tags"));
    expect(field()!.value).toBe("work, urgent");
    await type(field(), "gone");
    await press("Escape", {}, field()!);
    expect(field()).toBeNull();
    expect(h.api.setConversationTags).toHaveBeenCalledTimes(1);

    await click(q(".conv-tags"));
    await type(field(), "work");
    await leave(field());
    expect(h.api.setConversationTags.mock.lastCall).toEqual([1, '["work"]']);
  });

  it("opens the chat in its own window, or says why not", async () => {
    await mountApp();
    await rightClick(rows()[0]);
    await click(id("ctx-detach"));
    expect(h.api.openConversationWindow.mock.calls).toEqual([[1, "Chat 1"]]);
    expect(menu()).toBeNull();
    expect(id("error-bar")).toBeNull();

    h.api.openConversationWindow.mockRejectedValue("no window");
    await rightClick(rows()[0]);
    await click(id("ctx-detach"));
    expect(id("error-bar")!.textContent).toContain(
      "Failed to open window: no window",
    );
  });

  it("deletes with five seconds to undo", async () => {
    await mountApp();
    await click(rows()[0]);
    vi.useFakeTimers();
    await rightClick(rows()[0]);
    await click(id("ctx-delete"));
    expect(titles()).toEqual(["Chat 2"]);
    expect(h.props.chat.conversation).toBeNull();
    expect(toast()!.textContent).toContain('Conversation "Chat 1" deleted');

    // Deleted as far as the palette goes, too.
    await press("k", { metaKey: true });
    await type(id<HTMLInputElement>("command-palette-input"), "chat");
    expect(button("Chat 2")).toBeDefined();
    expect(id("command-palette")!.textContent).not.toContain("Chat 1");
    await press("Escape", {}, id("command-palette-input")!);

    await click(button("Undo"));
    expect(toast()).toBeNull();
    expect(titles()).toEqual(["Chat 1", "Chat 2"]);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(h.api.deleteConversation).not.toHaveBeenCalled();

    await rightClick(rows()[0]);
    await click(id("ctx-delete"));
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(h.api.deleteConversation).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    await settle();
    expect(h.api.deleteConversation).toHaveBeenCalledWith(1);
    expect(toast()).toBeNull();
    expect(titles()).toEqual(["Chat 2"]);
  });

  it("deletes at once when the notice is dismissed or a second chat is deleted", async () => {
    await mountApp();
    await rightClick(rows()[0]);
    await click(id("ctx-delete"));
    await rightClick(rows()[0]);
    await click(id("ctx-delete"));
    expect(h.api.deleteConversation.mock.calls).toEqual([[1]]);
    expect(toast()!.textContent).toContain('Conversation "Chat 2" deleted');
    await click(q('[aria-label="Dismiss notification"]'));
    expect(h.api.deleteConversation.mock.calls).toEqual([[1], [2]]);
    expect(toast()).toBeNull();
    expect(rows()).toHaveLength(0);
  });
});
