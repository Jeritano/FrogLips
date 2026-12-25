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
