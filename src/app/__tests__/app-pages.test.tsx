import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  chats,
  click,
  conv,
  id,
  mountApp,
  press,
  q,
  ready,
  resetApp,
  rows,
  settle,
  shown,
  type,
  unmountApp,
} from "./app-harness";
import { h } from "./app-stand-ins";

beforeEach(resetApp);
afterEach(unmountApp);

const tab = (view: string) => id(`view-tab-${view}`);
const selected = () =>
  Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).map(
    (t) => (t as HTMLElement).dataset.testid,
  );

describe("pages", () => {
  it("opens on the chat and loads no other page", async () => {
    await mountApp();
    expect(selected()).toEqual(["view-tab-chat"]);
    expect(shown(id("page-chat"))).toBe(true);
    for (const p of ["workflows", "knowledge", "mcp", "roundtable", "messaging"])
      expect(id(`page-${p}`), p).toBeNull();
  });

  it.each(["workflows", "knowledge", "mcp", "roundtable", "messaging"])(
    "keeps the %s page as it was while another one is shown",
    async (view) => {
      await mountApp();
      await click(tab(view));
      expect(selected()).toEqual([`view-tab-${view}`]);
      await type(id<HTMLInputElement>(`draft-${view}`), "half filled");
      await type(id<HTMLInputElement>("draft-chat"), "a question");

      await click(tab("chat"));
      expect(shown(id(`page-${view}`))).toBe(false);
      // Hidden: its polling and keyboard shortcuts are off.
      expect(h.live[view]).toBe(0);

      await click(tab(view));
      expect(shown(id(`page-${view}`))).toBe(true);
      expect(h.live[view]).toBe(1);
      expect(id<HTMLInputElement>(`draft-${view}`)!.value).toBe("half filled");
      expect(h.mounts[view]).toBe(1);
      expect(h.mounts.chat).toBe(1);
    },
  );

  it("keeps the chat switched on, but told it is not shown, behind a page", async () => {
    await mountApp();
    expect(h.props.chat.active).toBe(true);
    await click(tab("knowledge"));
    expect(h.live.chat).toBe(1);
    expect(h.props.chat.active).toBe(false);
    // The model picker belongs to the chat.
    expect(shown(id("page-picker"))).toBe(false);
    expect(h.mounts.picker).toBe(1);
    await click(tab("chat"));
    expect(shown(id("page-picker"))).toBe(true);
  });

  it("shows the top bar area of the page that is open only", async () => {
    await mountApp();
    const slots = () =>
      ["workflow-topbar-slot", "roundtable-topbar-slot"].map((s) => shown(id(s)));
    expect(slots()).toEqual([false, false]);
    await click(tab("workflows"));
    expect(slots()).toEqual([true, false]);
    await click(tab("roundtable"));
    expect(slots()).toEqual([false, true]);
  });

  it("marks the Chat button while a reply runs behind another page", async () => {
    await mountApp();
    const dot = () => !!tab("chat")!.querySelector(".view-nav-dot");
    await act(async () =>
      (h.props.chat.onRunningChange as (on: boolean) => void)(true),
    );
    expect(dot()).toBe(false);
    await click(tab("knowledge"));
    expect(dot()).toBe(true);
    await act(async () =>
      (h.props.chat.onRunningChange as (on: boolean) => void)(false),
    );
    expect(dot()).toBe(false);
  });

  it("goes to a page or chat another part of the app asks for", async () => {
    chats.rows = [conv(1), conv(2)];
    await mountApp();
    const ask = async (name: string, detail: unknown) => {
      await act(async () =>
        void window.dispatchEvent(new CustomEvent(name, { detail })),
      );
      await settle();
    };
    await ask("froglips:navigate", { view: "messaging" });
    expect(selected()).toEqual(["view-tab-messaging"]);
    await ask("froglips:navigate", { view: "nowhere" });
    expect(selected()).toEqual(["view-tab-messaging"]);

    await ask("froglips:open-conversation", { id: 99 });
    expect(selected()).toEqual(["view-tab-messaging"]);
    await ask("froglips:open-conversation", { id: 2 });
    expect(selected()).toEqual(["view-tab-chat"]);
    expect(h.props.chat.conversation).toMatchObject({ id: 2 });
  });
});

describe("chat and model", () => {
  it("gives the pages the backend's status, and the picker the chat's model", async () => {
    chats.rows = [conv(1, { model: "llama" })];
    await mountApp();
    expect(h.props.chat.status).toEqual(ready);
    expect(h.props.picker.desiredModel).toBeNull();
    await click(rows()[0]);
    expect(h.props.picker.desiredModel).toBe("llama");
    await act(async () =>
      (h.props.picker.onStatusChange as (s: unknown) => void)({
        ...ready,
        model: "other",
      }),
    );
    expect(h.props.chat.status).toMatchObject({ model: "other" });
  });

  it("starts the picked model for a chat that is sent without one", async () => {
    await mountApp();
    const ensure = h.props.chat.ensureModel as () => Promise<boolean>;
    await expect(ensure()).resolves.toBe(false);
    const start = vi.fn(async () => true);
    (h.props.picker.exposeStart as (fn: unknown) => void)(start);
    await expect(ensure()).resolves.toBe(true);
    expect(start).toHaveBeenCalledOnce();
  });

  it("shows a chat the moment its first message creates it, and a fork when made", async () => {
    await mountApp();
    chats.rows = [conv(5)];
    await act(async () =>
      (h.props.chat.onConversationCreated as (c: unknown) => void)(conv(5)),
    );
    await settle();
    expect(h.props.chat.conversation).toMatchObject({ id: 5 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].className).toContain("active");

    chats.rows = [conv(5), conv(6, { parent_conv_id: 5 })];
    await act(async () => (h.props.chat.onForked as (n: number) => unknown)(6));
    await settle();
    expect(h.props.chat.conversation).toMatchObject({ id: 6 });
    expect(rows().map((r) => r.dataset.depth)).toEqual(["0", "1"]);
  });

  it("hands the chat the same callbacks on every draw", async () => {
    await mountApp();
    const names = [
      "onConversationCreated",
      "onMemoriesChanged",
      "onForked",
      "ensureModel",
      "onRunningChange",
    ];
    const before = names.map((n) => h.props.chat[n]);
    const draws = h.draws.chat;
    await click(q(".topbar-theme"));
    await click(tab("knowledge"));
    expect(h.draws.chat).toBeGreaterThan(draws);
    expect(names.map((n) => h.props.chat[n])).toEqual(before);
  });

  it("starts a new chat from the button and with Cmd+N", async () => {
    chats.rows = [conv(1)];
    await mountApp();
    for (const go of [
      () => click(id("new-chat-btn")),
      () => press("n", { metaKey: true }),
    ]) {
      await click(rows()[0]);
      await click(tab("mcp"));
      await go();
      expect(selected()).toEqual(["view-tab-chat"]);
      expect(h.props.chat.conversation).toBeNull();
    }
  });
});
