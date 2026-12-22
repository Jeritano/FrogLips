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
});
