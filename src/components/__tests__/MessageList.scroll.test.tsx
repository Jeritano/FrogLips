import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Message } from "../../types";

vi.mock("../../lib/tauri-api", () => ({
  api: new Proxy({}, { get: () => async () => undefined }),
}));

/** The colors for Rust load when a test says so. */
const rustColors = vi.hoisted(() => {
  let load = () => {};
  const loaded = new Promise<void>((done) => (load = done));
  return { load, loaded };
});
vi.mock("highlight.js/lib/languages/rust", async (original) => {
  await rustColors.loaded;
  return original();
});

import { MessageList } from "../MessageList";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const said = (id: number, role: Message["role"], content: string): Message =>
  ({
    id,
    conversation_id: 1,
    role,
    content,
    created_at: 0,
    model: role === "assistant" ? "m1" : null,
  }) as Message;
const messages = [said(1, "user", "hi"), said(2, "assistant", "hello")];

let root: Root;
let box: HTMLElement;
/** jsdom has no layout: how tall the text is and where the user looks. */
const view = { height: 1000, top: 0 };
const scrolledTo = vi.fn();
const list = () => box.querySelector<HTMLElement>(".message-list")!;
const pill = () => box.querySelector<HTMLElement>('[data-testid="jump-latest"]');
const frame = () => act(async () => new Promise((r) => setTimeout(r, 40)));
const lookAt = async (top: number) => {
  view.top = top;
  list().dispatchEvent(new Event("scroll"));
  await frame();
};
type Props = Partial<Parameters<typeof MessageList>[0]>;
const render = async (props: Props = {}) => {
  await act(async () =>
    root.render(
      <MessageList
        messages={messages}
        conversationId={1}
        agentStatus="idle"
        currentModel="m1"
        {...props}
      />,
    ),
  );
};

beforeEach(() => {
  view.height = 1000;
  view.top = 700;
  scrolledTo.mockReset();
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
    () => view.height,
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(
    () => view.top,
  );
  vi.spyOn(Element.prototype, "scrollTo").mockImplementation(
    scrolledTo as never,
  );
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.restoreAllMocks();
});

describe("MessageList: following a reply", () => {
  it("scrolls with it, not on every frame, and smoothly only when idle", async () => {
    await render();
    await frame();
    expect(scrolledTo).toHaveBeenLastCalledWith({
      top: 1000,
      behavior: "smooth",
    });
    scrolledTo.mockClear();
    for (let i = 1; i <= 6; i++) {
      await render({ streaming: "a".repeat(i) });
      await frame();
    }
    expect(scrolledTo).toHaveBeenCalledTimes(2);
    expect(scrolledTo).toHaveBeenLastCalledWith({ top: 1000, behavior: "auto" });
  });

  it("stops when the user scrolls up, and offers the way back", async () => {
    await render({ streaming: "a" });
    await lookAt(100);
    scrolledTo.mockClear();
    expect(pill()).not.toBeNull();
    for (let i = 2; i <= 7; i++) await render({ streaming: "a".repeat(i) });
    await frame();
    expect(scrolledTo).not.toHaveBeenCalled();
    await act(async () => pill()!.click());
    expect(scrolledTo).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" });
    expect(pill()).toBeNull();
  });

  it("does not offer the way back when nothing is coming in", async () => {
    await render();
    await lookAt(100);
    expect(pill()).toBeNull();
  });

  it("follows again in another chat", async () => {
    await render({ streaming: "a" });
    await lookAt(100);
    await render({ conversationId: 2, messages: [], streaming: undefined });
    scrolledTo.mockClear();
    await render({ conversationId: 2, messages });
    await frame();
    expect(scrolledTo).toHaveBeenCalled();
  });
});

describe("MessageList: the buttons on a code block", () => {
  it("wrap long lines and copy the code", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await render({
      messages: [said(1, "assistant", "```\nlet a = 1;\n```")],
    });
    const wrap = box.querySelector<HTMLElement>(".code-wrap-btn")!;
    await act(async () => wrap.click());
    expect(box.querySelector(".code-block")!.classList).toContain("wrap");
    await act(async () => wrap.click());
    expect(box.querySelector(".code-block")!.classList).not.toContain("wrap");
    const copy = box.querySelector<HTMLElement>(".code-copy-btn")!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("let a = 1;"));
    expect(copy.textContent).toBe("Copied");
  });

  const blocks = () => [...box.querySelectorAll<HTMLElement>(".code-block")];
  const wrapped = () => blocks().map((b) => b.classList.contains("wrap"));
  const pressed = () =>
    blocks().map((b) =>
      b.querySelector(".code-wrap-btn")!.classList.contains("active"),
    );
  const clickWrap = (i: number) =>
    act(async () =>
      blocks()[i].querySelector<HTMLElement>(".code-wrap-btn")!.click(),
    );
  const colored = () => box.querySelector(".hljs-keyword") !== null;

  it("keep lines wrapped when the colors of the code load later", async () => {
    await render({
      messages: [
        said(
          1,
          "assistant",
          "```\nplain\n```\n\n```rust\nfn main() {}\n```\n\n```\nend\n```",
        ),
      ],
    });
    expect(colored()).toBe(false);
    await clickWrap(1);
    rustColors.load();
    for (let i = 0; i < 100 && !colored(); i++) await frame();
    expect(colored()).toBe(true);
    expect(wrapped()).toEqual([false, true, false]);
    expect(pressed()).toEqual([false, true, false]);
    await clickWrap(1);
    expect(wrapped()).toEqual([false, false, false]);
  });

  it("keep lines wrapped while the rest of the reply comes in", async () => {
    const start = "```\nlet a = 1;\n```\n\n";
    await render({ streaming: start });
    await clickWrap(0);
    await render({ streaming: `${start}Then:\n\n\`\`\`\nlet b;\n\`\`\`\n\n` });
    expect(wrapped()).toEqual([true, false]);
    expect(pressed()).toEqual([true, false]);
  });

  describe("when the finished reply takes the place of the one being written", () => {
    const code = "```\nlet a = 1;\n```";
    const reply = `First:\n\n${code}\n\nThen:\n\n\`\`\`\nlet b;\n\`\`\`\n\nDone.`;
    const question = said(1, "user", "write it");
    const written = async () => {
      await render({ messages: [question], streaming: reply });
      expect(wrapped()).toEqual([false, false]);
      await clickWrap(1);
    };

    it("keep lines wrapped, also when it is saved a moment later", async () => {
      await written();
      await render({ messages: [question] });
      expect(blocks()).toHaveLength(0);
      const messages = [question, said(2, "assistant", reply)];
      await render({ messages });
      expect(wrapped()).toEqual([false, true]);
      expect(pressed()).toEqual([false, true]);
      // Unwrapped by hand, it stays that way with the next message.
      await clickWrap(1);
      await render({ messages: [...messages, said(3, "user", "thanks")] });
      expect(wrapped()).toEqual([false, false]);
    });

    it("keep lines wrapped when both happen at once", async () => {
      await written();
      await render({ messages: [question, said(2, "assistant", reply)] });
      expect(wrapped()).toEqual([false, true]);
    });

    it("do not wrap a block that was unwrapped again", async () => {
      await written();
      await clickWrap(1);
      await render({ messages: [question, said(2, "assistant", reply)] });
      expect(wrapped()).toEqual([false, false]);
    });

    it("do not wrap the same code in another chat", async () => {
      await written();
      await render({
        conversationId: 2,
        messages: [question, said(9, "assistant", reply)],
      });
      expect(wrapped()).toEqual([false, false]);
    });
  });

  it("do not wrap other code that takes the place of a wrapped block", async () => {
    await render({ streaming: "```\nlet a = 1;\n```\n\n" });
    await clickWrap(0);
    await render({ streaming: "```\nlet b = 2;\n```\n\n" });
    expect(wrapped()).toEqual([false]);
  });
});

describe("MessageList: which model answered", () => {
  it("says so at the end and above a reply from another one", async () => {
    await render();
    expect(box.querySelector(".model-end-footer")!.textContent).toBe(
      "Still on m1",
    );
    await render({ currentModel: "m2" });
    expect(box.querySelector(".model-end-footer")!.textContent).toBe(
      "Last response from m1 · now on m2",
    );
    await render({ currentModel: "m2", streaming: "a" });
    expect(box.querySelector(".model-end-footer")).toBeNull();
    expect(box.querySelector(".model-divider.change")!.textContent).toContain(
      "Switched to m2",
    );
  });
});
