import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  button,
  chats,
  click,
  conv,
  dialog,
  fire,
  id,
  mountApp,
  press,
  q,
  resetApp,
  rows,
  settle,
  shown,
  type,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";

beforeEach(resetApp);
afterEach(async () => {
  await unmountApp();
  vi.useRealTimers();
});

const hamburger = () => q<HTMLButtonElement>(".topbar-hamburger")!;
const menu = () => q(".topbar-menu");
const palette = () => id("command-palette");
/** Runs the palette's command with this label. */
async function command(label: string) {
  await press("k", { metaKey: true });
  await type(id<HTMLInputElement>("command-palette-input"), label);
  const row = Array.from(
    document.querySelectorAll<HTMLElement>(".cmdk-row"),
  ).find((r) => r.querySelector(".cmdk-row-label")?.textContent === label);
  await click(row);
  expect(palette()).toBeNull();
}
const keepsFocus = async (el: Element | null) =>
  (
    await fire(
      el!,
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    )
  ).defaultPrevented;

describe("locked layout", () => {
  it("keeps + New chat above the search box and the menu button first in the top row", async () => {
    await mountApp();
    const all = Array.from(q(".sidebar")!.querySelectorAll("*"));
    const at = (el: Element | null) => all.indexOf(el!);
    expect(at(id("new-chat-btn"))).toBeGreaterThan(at(q(".view-nav")));
    expect(at(id("new-chat-btn"))).toBeLessThan(at(q(".conv-search")));
    expect(at(q(".conv-search"))).toBeLessThan(at(id("conv-list")));
    expect(
      Array.from(q(".sidebar-top")!.querySelectorAll("button"), (b) =>
        b.getAttribute("aria-label"),
      ),
    ).toEqual(["Menu", "Collapse sidebar"]);
  });
});

describe("menu", () => {
  const labels = () =>
    Array.from(menu()!.querySelectorAll('[role="menuitem"]'), (b) =>
      b.textContent!.trim(),
    );

  it("lists its windows; Branches only while a chat is open", async () => {
    chats.rows = [conv(1)];
    await mountApp();
    expect(hamburger().getAttribute("aria-expanded")).toBe("false");
    await click(hamburger());
    expect(hamburger().getAttribute("aria-expanded")).toBe("true");
    const always = [
      "Dashboard",
      "Memories",
      "About You",
      "Appearance",
      "Settings…",
      "Knowledge",
      "Privacy & safety",
      "Diagnostics",
      "Re-run setup wizard",
    ];
    expect(labels()).toEqual(always);
    await click(hamburger());
    expect(menu()).toBeNull();
    await click(rows()[0]);
    await click(hamburger());
    expect(labels()).toEqual([
      ...always.slice(0, 4),
      "Branches",
      ...always.slice(4),
    ]);
  });

  it("closes shortly after the button loses focus, unless opened again", async () => {
    await mountApp();
    vi.useFakeTimers();
    const blur = () =>
      fire(hamburger(), new FocusEvent("focusout", { bubbles: true }));
    const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await click(hamburger());
    // Its rows keep the focus on the button, so a click on one still lands.
    expect(await keepsFocus(id("menu-settings"))).toBe(true);
    await blur();
    await later(140);
    expect(menu()).not.toBeNull();
    await later(20);
    expect(menu()).toBeNull();

    await click(hamburger());
    await blur();
    await click(hamburger());
    await click(hamburger());
    await later(500);
    expect(menu()).not.toBeNull();
  });

  it("closes on Escape and on a press elsewhere", async () => {
    await mountApp();
    await click(hamburger());
    await press("Escape");
    expect(menu()).toBeNull();
    await click(hamburger());
    const down = (el: Element) =>
      fire(el, new Event("pointerdown", { bubbles: true }));
    await down(id("menu-settings")!);
    expect(menu()).not.toBeNull();
    await down(document.body);
    expect(menu()).toBeNull();
  });

  it("goes to Knowledge", async () => {
    await mountApp();
    await click(hamburger());
    await click(id("menu-knowledge"));
    expect(menu()).toBeNull();
    expect(shown(id("page-knowledge"))).toBe(true);
  });

  it("runs the setup wizard again", async () => {
    await mountApp();
    await click(hamburger());
    await click(id("menu-rerun-wizard"));
    // Setup stays done, so quitting halfway does not bring the wizard back.
    expect(h.api.setupCompleteSet).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
    expect(id("page-wizard")).not.toBeNull();
  });
});

describe("windows", () => {
  const windows: [string, string, string | null][] = [
    ["open-dashboard", "Usage dashboard", "Open Dashboard"],
    ["menu-memories", "Memories", "Open Memories"],
    ["menu-about-you", "About You", null],
    ["menu-appearance", "Appearance settings", null],
    ["menu-settings", "Settings", "Open Settings"],
    ["menu-privacy", "Privacy and safety", "Open Privacy & Security"],
    ["menu-diagnostics", "Diagnostics", "Open Diagnostics"],
  ];

  it.each(windows)(
    "opens from the menu (%s) and closes with Escape and its Close button",
    async (item, name, paletteLabel) => {
      await mountApp();
      hamburger().focus();
      await click(hamburger());
      await click(id(item));
      expect(menu()).toBeNull();
      expect(dialog(name)).not.toBeNull();
      await press("Escape");
      expect(dialog(name)).toBeNull();
      expect(document.activeElement).toBe(hamburger());

      if (paletteLabel) await command(paletteLabel);
      else {
        await click(hamburger());
        await click(id(item));
      }
      expect(dialog(name)).not.toBeNull();
      await click(dialog(name)!.querySelector('[aria-label^="Close"]'));
      expect(dialog(name)).toBeNull();
    },
  );

  it("closes Memories on a click beside it, not in it", async () => {
    await mountApp();
    await command("Open Memories");
    await click(q(".memories-modal"));
    expect(dialog("Memories")).not.toBeNull();
    await click(dialog("Memories"));
    expect(dialog("Memories")).toBeNull();
  });

  it("asks for the memories of the open folder and chat", async () => {
    chats.rows = [conv(4)];
    h.api.agentWorkspaceStatus.mockResolvedValue({
      workspace_root: "/work",
      unavailable: null,
    });
    await mountApp();
    await click(rows()[0]);
    await command("Open Memories");
    expect(h.api.listMemories.mock.calls[0]).toEqual(["active", "/work", 4]);
  });

  it("closes the topmost window only", async () => {
    await mountApp();
    await command("Open Settings");
    await command("Open Memories");
    await press("Escape");
    expect(dialog("Memories")).toBeNull();
    expect(dialog("Settings")).not.toBeNull();
    await press("Escape");
    expect(dialog("Settings")).toBeNull();
  });

  it("sets the theme from Settings and from Appearance alike", async () => {
    await mountApp();
    const theme = () => document.documentElement.dataset.theme;
    await command("Open Settings");
    const choice = id<HTMLSelectElement>("settings-theme-pref")!;
    expect(choice.value).toBe("dark");
    choice.value = "light";
    await fire(choice, new Event("change", { bubbles: true }));
    expect(theme()).toBe("light");
    await press("Escape");
    await click(hamburger());
    await click(id("menu-appearance"));
    const picked = () =>
      dialog("Appearance settings")!.querySelector(
        '[aria-label="App theme"] [aria-checked="true"]',
      )!;
    expect(picked().textContent).toBe("Light");
    await click(picked().nextElementSibling);
    expect(picked().textContent).toBe("Dark");
    expect(theme()).toBe("dark");
    expect(q(".topbar-theme")!.title).toBe("Switch to light theme");
  });

  it("runs the setup wizard again from Settings", async () => {
    await mountApp();
    await command("Open Settings");
    await click(button("Re-run"));
    expect(id("page-wizard")).not.toBeNull();
  });

  it("shows the branches from the topmost chat and opens the picked one", async () => {
    chats.rows = [conv(1), conv(2, { parent_conv_id: 1 })];
    h.api.conversationForkTree = vi.fn(async (root: number) => ({
      id: root,
      title: "Chat 1",
      children: [{ id: 2, title: "Chat 2", children: [] }],
    }));
    await mountApp();
    await click(rows()[1]);
    await click(hamburger());
    await click(id("menu-fork-tree"));
    expect(dialog("Branches")).not.toBeNull();
    const nodes = () =>
      document.querySelectorAll<HTMLElement>(".fork-tree-node-btn");
    await vi.waitFor(() => expect(nodes()).toHaveLength(2));
    expect(h.api.conversationForkTree.mock.calls[0]).toEqual([1]);
    await click(nodes()[0]);
    expect(dialog("Branches")).toBeNull();
    expect(h.props.chat.conversation).toMatchObject({ id: 1 });
  });
});

describe("keyboard shortcuts", () => {
  const sheet = () => id("shortcuts-overlay");

  it("shows the cheatsheet with ?, and puts it away with ?, Escape, Close or a click beside it", async () => {
    await mountApp();
    const away: (() => unknown)[] = [
      () => press("?"),
      () => press("Escape"),
      () => click(sheet()!.querySelector('[aria-label="Close"]')),
      () => click(sheet()),
    ];
    for (const close of away) {
      await press("?");
      expect(
        Array.from(sheet()!.querySelectorAll(".shortcuts-label"), (l) =>
          l.textContent,
        ),
      ).toEqual([
        "New chat",
        "Command palette",
        "Browse & download models",
        "Open Settings",
        "Show this cheatsheet",
        "Close dialogs & menus",
      ]);
      await close();
      expect(sheet()).toBeNull();
    }
  });

  it("leaves keys typed in a field alone", async () => {
    chats.rows = [conv(1)];
    await mountApp();
    await click(rows()[0]);
    const editable = document.body.appendChild(document.createElement("div"));
    Object.defineProperty(editable, "isContentEditable", { value: true });
    for (const el of [q(".conv-search")!, editable]) {
      const typed = [await press("?", {}, el)];
      for (const key of ["n", "l", "k", ","])
        typed.push(await press(key, { metaKey: true }, el));
      expect(typed.map((e) => e.defaultPrevented)).not.toContain(true);
    }
    editable.remove();
    expect(sheet()).toBeNull();
    expect(palette()).toBeNull();
    expect(dialog("Settings")).toBeNull();
    expect(h.mounts.library).toBeUndefined();
    expect(h.props.chat.conversation).toMatchObject({ id: 1 });
  });

  it("opens the palette, the settings and the model library, with Cmd or Ctrl", async () => {
    await mountApp();
    await press("K", { ctrlKey: true });
    expect(palette()).not.toBeNull();
    await press("k", { metaKey: true });
    expect(palette()).toBeNull();
    await press(",", { metaKey: true });
    expect(dialog("Settings")).not.toBeNull();
    await press("Escape");
    // The library belongs to the model picker, which only the chat shows.
    await click(id("view-tab-workflows"));
    await press("l", { ctrlKey: true });
    expect(h.mounts.library).toBe(1);
    expect(shown(id("page-picker"))).toBe(true);
    // Without a modifier these are plain letters.
    await press("k");
    expect(palette()).toBeNull();
  });
});

describe("command palette", () => {
  it.each([
    ["Go to Flows", "workflows"],
    ["Go to Chat", "chat"],
    ["Go to Table (Roundtable)", "roundtable"],
    ["Go to Knowledge", "knowledge"],
    ["Go to Skills & Tools", "mcp"],
  ])("%s", async (label, view) => {
    await mountApp();
    await click(id("view-tab-messaging"));
    await command(label);
    expect(id(`view-tab-${view}`)!.getAttribute("aria-selected")).toBe("true");
  });

  it("opens a chat by its title", async () => {
    chats.rows = [conv(1, { title: "Boats" })];
    await mountApp();
    await click(id("view-tab-mcp"));
    await command("Boats");
    expect(h.props.chat.conversation).toMatchObject({ id: 1 });
    expect(h.props.chat.active).toBe(true);
    await command("New chat");
    expect(h.props.chat.conversation).toBeNull();
  });

  it("puts the focus on the model picker, or opens its library, from any page", async () => {
    await mountApp();
    await click(id("view-tab-mcp"));
    await command("Focus model picker");
    expect(shown(id("page-picker"))).toBe(true);
    expect(document.activeElement).toBe(q("[data-shortcut='focus-model']"));
    await click(id("view-tab-mcp"));
    await command("Browse & download models");
    expect(h.mounts.library).toBe(1);
  });

  it("switches the theme each time it is asked to", async () => {
    await mountApp();
    const theme = () => document.documentElement.dataset.theme;
    expect(theme()).toBe("dark");
    await command("Toggle light/dark theme");
    expect(theme()).toBe("light");
    await command("Toggle light/dark theme");
    expect(theme()).toBe("dark");
  });

  it("shows the cheatsheet, the tour and the wizard", async () => {
    await mountApp();
    await command("Keyboard shortcuts");
    expect(id("shortcuts-overlay")).not.toBeNull();
    await press("Escape");
    await command("Take a tour");
    expect(id("first-run-tour")).not.toBeNull();
    await press("Escape");
    await command("Re-run setup wizard");
    await settle();
    expect(id("page-wizard")).not.toBeNull();
  });
});
