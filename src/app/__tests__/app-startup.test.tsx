import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { clearDiag, listDiag } from "../../lib/diagnostics";
import {
  backend,
  chats,
  click,
  conv,
  dialog,
  id,
  mountApp,
  press,
  q,
  ready,
  resetApp,
  settle,
  titles,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";

beforeEach(() => {
  resetApp();
  delete document.documentElement.dataset.theme;
});
afterEach(unmountApp);

const wizard = () => id("page-wizard");
const tour = () => id("first-run-tour");
const tourSeen = () => localStorage.getItem("froglips.tourSeen");
const theme = () => document.documentElement.dataset.theme;

describe("first run", () => {
  it("shows a returning user neither the wizard nor the tour", async () => {
    await mountApp();
    expect(wizard()).toBeNull();
    expect(tour()).toBeNull();
    expect(tourSeen()).toBe("true");
    expect(h.api.setupCompleteSet).not.toHaveBeenCalled();
  });

  it("marks an install that already has a model as set up", async () => {
    h.api.setupCompleteGet.mockResolvedValue(false);
    h.api.settingsGet.mockResolvedValue({ theme: "dark", last_model: "llama" });
    await mountApp();
    expect(h.api.setupCompleteSet.mock.calls).toEqual([[true]]);
    expect(wizard()).toBeNull();
    expect(tour()).toBeNull();
    expect(tourSeen()).toBe("true");
  });

  it("shows a new user the wizard first and the tour after it", async () => {
    h.api.setupCompleteGet.mockResolvedValue(false);
    await mountApp();
    expect(wizard()).not.toBeNull();
    expect(tour()).toBeNull();
    expect(tourSeen()).toBeNull();

    await act(async () =>
      (h.props.wizard.onDone as (r: object) => unknown)({}),
    );
    await settle();
    expect(h.api.setupCompleteSet.mock.calls).toEqual([[true]]);
    expect(wizard()).toBeNull();
    expect(tour()).not.toBeNull();
    await press("Escape");
    expect(tour()).toBeNull();
    expect(tourSeen()).toBe("true");
  });

  it("shows the wizard when it cannot tell, and closes it even if that is not saved", async () => {
    h.api.setupCompleteGet.mockRejectedValue(new Error("no answer"));
    h.api.setupCompleteSet.mockRejectedValue(new Error("disk full"));
    await mountApp();
    expect(wizard()).not.toBeNull();
    await act(async () =>
      (h.props.wizard.onDone as (r: object) => unknown)({}),
    );
    await settle();
    expect(wizard()).toBeNull();
  });

  it.each([
    ["ollama", true],
    ["mlx", true],
    ["native", false],
  ])(
    "puts the wizard's sample question in the chat; with %s agent mode on is %s",
    async (backendName, agent) => {
      h.api.setupCompleteGet.mockResolvedValue(false);
      await mountApp();
      await click(id("view-tab-knowledge"));
      const seen: unknown[] = [];
      const prefill = (e: Event) => seen.push((e as CustomEvent).detail.text);
      const arm = () => seen.push("agent");
      window.addEventListener("chat-input:prefill", prefill);
      window.addEventListener("chat-window:agent-first-run", arm);
      try {
        await act(async () =>
          (h.props.wizard.onDone as (r: object) => unknown)({
            samplePrompt: "What is in my folder?",
            backend: backendName,
          }),
        );
        await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
      } finally {
        window.removeEventListener("chat-input:prefill", prefill);
        window.removeEventListener("chat-window:agent-first-run", arm);
      }
      expect(seen).toEqual(
        agent ? ["What is in my folder?", "agent"] : ["What is in my folder?"],
      );
      expect(h.props.chat.active).toBe(true);
    },
  );
});

describe("start-up", () => {
  it("applies the saved theme without saving it again", async () => {
    h.api.settingsGet.mockResolvedValue({ theme: "light" });
    await mountApp();
    expect(theme()).toBe("light");
    expect(h.api.settingsSet).not.toHaveBeenCalled();
    const toggle = q(".topbar-theme")!;
    expect(toggle.title).toBe("Switch to dark theme");

    await click(toggle);
    expect(theme()).toBe("dark");
    expect(toggle.title).toBe("Switch to light theme");
    expect(h.api.settingsSet.mock.calls).toEqual([[{ theme: "dark" }]]);
  });

  it("asks about the database last, as the answer may wait for it to open", async () => {
    await mountApp();
    const first = (cmd: string) => h.api[cmd].mock.invocationCallOrder[0];
    for (const cmd of [
      "serverStatus",
      "listConversations",
      "setupCompleteGet",
      "settingsGet",
    ])
      expect(first(cmd), cmd).toBeLessThan(first("dbUnavailableNotice"));
  });

  it("releases runs left from an earlier load of the page, once", async () => {
    await mountApp();
    expect(h.api.agentRunReset).toHaveBeenCalledOnce();
  });
});

describe("backend events", () => {
  it("shows why a model stopped, once per failure", async () => {
    await mountApp();
    const bar = () => id("error-bar")?.textContent ?? null;
    const down = { ...ready, running: false, last_error: "mlx crashed" };
    await backend("server-status", down);
    expect(h.props.chat.status).toEqual(down);
    expect(bar()).toContain("mlx crashed");

    await click(q('[aria-label="Dismiss error"]'));
    await backend("server-status", { ...down });
    expect(bar()).toBeNull();

    await backend("server-status", ready);
    await backend("server-status", down);
    expect(bar()).toContain("mlx crashed");
  });

  it("reads an error out to a screen reader", async () => {
    await mountApp();
    await backend("server-status", { ...ready, last_error: "out of memory" });
    await act(() => new Promise((r) => setTimeout(r, 80)));
    expect(q('.sr-only[role="status"]')!.textContent).toBe(
      "Error: out of memory",
    );
  });

  it("reloads the chats, and the memories on screen, when a chat changed", async () => {
    chats.rows = [conv(1, { title: "New chat" })];
    await mountApp();
    await click(q(".topbar-hamburger"));
    await click(id("menu-memories"));
    expect(dialog("Memories")).not.toBeNull();
    const counted = h.api.listMemories.mock.calls.length;

    chats.rows = [conv(1, { title: "Boats" })];
    await backend("conversation-updated", 1);
    expect(titles()).toEqual(["Boats"]);
    expect(h.api.listMemories.mock.calls.length).toBeGreaterThan(counted);
  });

  it("puts backend warnings in the diagnostics list", async () => {
    await mountApp();
    clearDiag();
    await backend("app-diagnostics", {
      level: "error",
      source: "mcp",
      message: "server gone",
      detail: { code: 1 },
    });
    await backend("app-diagnostics", { level: "loud", message: 7 });
    await backend("app-diagnostics", null);
    expect(
      listDiag().map(({ level, source, message }) => ({ level, source, message })),
    ).toEqual(
      expect.arrayContaining([
        { level: "error", source: "mcp", message: "server gone" },
        { level: "info", source: "rust", message: "" },
      ]),
    );
    expect(listDiag()).toHaveLength(2);
  });
});
