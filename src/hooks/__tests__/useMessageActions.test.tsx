import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type { Message } from "../../types";

const deleteMessage = vi.fn(async (_id: number) => undefined);
vi.mock("../../lib/tauri-api", () => ({
  api: {
    deleteMessage: (id: number) => deleteMessage(id),
    conversationFork: vi.fn(async () => 2),
  },
}));

import {
  useMessageActions,
  type UseMessageActionsResult,
} from "../useMessageActions";

const images = [{ base64: "AAAA", mime: "image/png", size_bytes: 3 }];
const messages: Message[] = [
  { id: 1, conversation_id: 1, role: "user", content: "what is this?", images },
  { id: 2, conversation_id: 1, role: "assistant", content: "a frog" },
];

let root: Root;
let container: HTMLDivElement;
let actions: UseMessageActionsResult;
const resend = vi.fn(async (..._a: unknown[]) => undefined);
const setErr = vi.fn();

const readyToSend = vi.fn(async () => true);

function mount(ready = true) {
  readyToSend.mockResolvedValue(ready);
  function Harness() {
    actions = useMessageActions({
      messages,
      conversation: { id: 1, title: "t", model: "m", created_at: 1 },
      isWorking: false,
      resend,
      setMessages: vi.fn(),
      setErr,
      readyToSend,
    });
    return null;
  }
  act(() => root.render(<Harness />));
}

async function editAndSubmit() {
  act(() => actions.onEditUser(messages[0]));
  await act(() => actions.submitEdit());
}

beforeEach(() => {
  deleteMessage.mockClear();
  resend.mockClear();
  setErr.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

describe("useMessageActions", () => {
  const runs: [string, () => Promise<unknown>][] = [
    ["regenerate", () => act(() => actions.onRegenerate())],
    ["edit and retry", editAndSubmit],
    ["retry", () => act(async () => void (await actions.retryLast()))],
  ];

  it.each(runs)("%s sends the message's images again", async (_n, run) => {
    mount(true);
    await run();
    expect(resend.mock.calls[0][3]).toEqual(images);
  });

  it.each(runs)("%s deletes nothing when a send cannot go out", async (_n, run) => {
    mount(false);
    await run();
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });

  it("keeps the editor open when the edit is refused", async () => {
    mount(false);
    await editAndSubmit();
    expect(actions.editState?.text).toBe("what is this?");
  });
});
