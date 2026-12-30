import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Message } from "../../types";

vi.mock("../../lib/memory-client", async (orig) => {
  const real = await (orig() as Promise<typeof import("../../lib/memory-client")>);
  return { ...real, saveMemory: vi.fn(async () => undefined), embed: vi.fn(async () => null) };
});

import { MessageList } from "../MessageList";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ch = (...cps: number[]) => String.fromCodePoint(...cps);
const [RLO, PDF, ZWSP] = [ch(0x202e), ch(0x202c), ch(0x200b)];

async function mount(messages: Message[]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MessageList messages={messages} conversationId={7} />);
  });
  return {
    container,
    async teardown() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("MessageList copy", () => {
  afterEach(() => vi.restoreAllMocks());

  it("copies code and messages as shown, without hidden characters", async () => {
    const writeText = vi.fn(async (_t: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const code = `echo one${RLO} two${PDF}${ZWSP}`;
    const content = "Run this:\n\n```sh\n" + code + "\n```\n";
    const h = await mount([
      { id: 1, conversation_id: 7, role: "assistant", content, created_at: 1 },
    ]);
    const copy = h.container.querySelector<HTMLButtonElement>(".code-copy-btn")!;
    await act(async () => {
      copy.click();
    });
    expect(writeText).toHaveBeenLastCalledWith("echo one two\n");
    const msgCopy = [...h.container.querySelectorAll<HTMLButtonElement>(".msg-action")].find(
      (b) => b.textContent === "Copy",
    )!;
    await act(async () => {
      msgCopy.click();
    });
    expect(writeText).toHaveBeenLastCalledWith("Run this:\n\n```sh\necho one two\n```\n");
    await h.teardown();
  });

  it("draws message text outside code in the order it is copied", async () => {
    const writeText = vi.fn(async (_t: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const reordered = `Safe: ${RLO}tail-first${PDF} end`;
    const h = await mount([
      { id: 1, conversation_id: 7, role: "user", content: reordered, created_at: 1 },
      {
        id: 2,
        conversation_id: 7,
        role: "assistant",
        content: `<think>plan ${RLO}x${PDF}</think>\n${reordered}`,
        created_at: 2,
      },
    ]);
    const controls = /[\u202A-\u202E\u2066-\u2069]/;
    const walker = document.createTreeWalker(h.container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      expect(controls.test(n.nodeValue ?? ""), n.nodeValue ?? "").toBe(false);
    }
    const user = h.container.querySelector(".message.user .content")!;
    expect(user.textContent).toBe("Safe: tail-first end");
    expect(user.querySelectorAll(".hidden-char-mark").length).toBe(2);
    const thought = h.container.querySelector(".thinking-body")!;
    expect(thought.textContent).toBe("plan x");
    expect(thought.querySelectorAll(".hidden-char-mark").length).toBe(2);
    const prose = h.container.querySelector(".message.assistant .markdown p")!;
    expect(prose.textContent).toBe("Safe: tail-first end");
    const copies = [...h.container.querySelectorAll<HTMLButtonElement>(".msg-action")].filter(
      (b) => b.textContent === "Copy",
    );
    await act(async () => {
      copies[0].click();
    });
    expect(writeText).toHaveBeenLastCalledWith(user.textContent);
    await h.teardown();
  });

  it("draws ordinary message text unchanged", async () => {
    const h = await mount([
      { id: 1, conversation_id: 7, role: "user", content: "plain words", created_at: 1 },
    ]);
    const user = h.container.querySelector(".message.user .content")!;
    expect(user.textContent).toBe("plain words");
    expect(user.querySelector(".hidden-char-mark")).toBeNull();
    await h.teardown();
  });

  it("copies ordinary code unchanged", async () => {
    const writeText = vi.fn(async (_t: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const h = await mount([
      { id: 1, conversation_id: 7, role: "assistant", content: "```py\nprint('hi')\n```\n", created_at: 1 },
    ]);
    await act(async () => {
      h.container.querySelector<HTMLButtonElement>(".code-copy-btn")!.click();
    });
    expect(writeText).toHaveBeenLastCalledWith("print('hi')\n");
    await h.teardown();
  });

  it("draws a plan step in the order it is stored", async () => {
    const plan = (step: string) =>
      JSON.stringify({ ok: true, plan: [{ step, status: "in_progress" }, { step: "check it", status: "pending" }] });
    const h = await mount([
      { id: 1, conversation_id: 7, role: "tool", tool_name: "update_plan", content: plan(`run ${RLO}hs.x${PDF}`), created_at: 1 } as Message,
    ]);
    const steps = [...h.container.querySelectorAll(".plan-step-text")];
    expect(steps.map((s) => s.textContent)).toEqual(["run hs.x", "check it"]);
    expect([...steps[0].querySelectorAll(".hidden-char-mark")].map((m) => m.getAttribute("data-hidden"))).toEqual([
      "⟦RLO⟧",
      "⟦PDF⟧",
    ]);
    expect(steps[1].querySelector(".hidden-char-mark")).toBeNull();
    await h.teardown();
  });
});
