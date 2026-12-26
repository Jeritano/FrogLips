import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Message } from "../../types";
import { MessageList } from "../MessageList";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let box: HTMLElement;

async function show(messages: Message[]) {
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => {
    root!.render(
      <MessageList
        messages={messages}
        conversationId={1}
        agentStatus="idle"
        onEditUser={vi.fn()}
      />,
    );
  });
}

const msg = (id: number, role: string, content: string, extra = {}) =>
  ({ id, conversation_id: 1, role, content, created_at: id, ...extra }) as Message;
const long = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    msg(i + 1, i % 2 ? "assistant" : "user", `msg-${i + 1}`),
  );
const rows = () => box.querySelectorAll(".message").length;
const more = () =>
  box.querySelector<HTMLButtonElement>('[data-testid="show-earlier"]');

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("MessageList: earlier messages", () => {
  it.each([
    [160, [150, 160]],
    [400, [150, 300, 400]],
  ])("shows all of %i messages step by step", async (n, steps) => {
    await show(long(n));
    const seen = [rows()];
    while (more()) {
      await act(async () => more()!.click());
      seen.push(rows());
      expect(seen.length).toBeLessThan(10);
    }
    expect(seen).toEqual(steps);
    expect(box.textContent).toContain("msg-1");
  });
});

describe("MessageList: edit and retry", () => {
  it("stays on the last question after a run that used tools", async () => {
    await show([
      msg(1, "user", "first"),
      msg(2, "assistant", "", {
        tool_calls: [{ function: { name: "read_file", arguments: {} } }],
      }),
      msg(3, "tool", "output", { tool_name: "read_file" }),
      msg(4, "assistant", "answer"),
      msg(5, "user", "second"),
      msg(6, "assistant", "answer 2"),
    ]);
    const edit = [...box.querySelectorAll('[title="Edit and retry"]')];
    expect(edit).toHaveLength(1);
    expect(edit[0].closest(".message")?.textContent).toContain("second");
  });
});

const click = async (el: Element) => {
  await act(async () => (el as HTMLElement).click());
};
async function find(query: string) {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", metaKey: true }),
    );
  });
  const input = box.querySelector<HTMLInputElement>(
    '[data-testid="find-input"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("MessageList: find", () => {
  it("marks only message text and scrolls only when the query changes", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const first = [
      msg(1, "user", "copy this fork"),
      msg(2, "assistant", "<think>secret fork</think>a fork"),
    ];
    await show(first);
    await find("fork");
    const marked = () => [...box.querySelectorAll("mark.find-hit")];
    expect(marked()).toHaveLength(2);
    expect(scroll).toHaveBeenCalledTimes(1);
    await act(async () => {
      root!.render(
        <MessageList
          messages={[...first, msg(3, "assistant", "another fork")]}
          conversationId={1}
          agentStatus="idle"
          streaming="a live fork"
        />,
      );
    });
    expect(marked()).toHaveLength(3);
    expect(marked().some((m) => m.closest(".streaming-plain"))).toBe(false);
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});

describe("MessageList: reasoning", () => {
  it("copies the answer without the hidden reasoning", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await show([msg(1, "assistant", "<think>hidden</think>\n\nanswer")]);
    await click(box.querySelector('[title="Copy message text"]')!);
    expect(writeText).toHaveBeenCalledWith("answer");
  });

  it("keeps an answer that only mentions the tag", async () => {
    await show([msg(1, "assistant", "The `<think>` tag marks reasoning.")]);
    expect(box.querySelector('[data-testid="thinking"]')).toBeNull();
    expect(box.querySelector(".content")?.textContent).toContain(
      "marks reasoning",
    );
  });
});
