import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    m.handlers.set(name, fn);
    return () => m.handlers.delete(name);
  },
}));
vi.mock("../../lib/tauri-api", () => ({
  api: { dictationStart: async () => {}, dictationStop: async () => {} },
}));

import { ChatInput } from "../ChatInput";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
const area = () => box.querySelector("textarea") as HTMLTextAreaElement;
const hear = (text: string) =>
  act(async () => m.handlers.get("dictation-partial")!({ payload: text }));
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      area(),
      text,
    );
    area().dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(async () => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(<ChatInput onSend={() => {}} />));
  await act(async () =>
    (box.querySelector('[aria-label="Start dictation"]') as HTMLElement).click(),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  m.handlers.clear();
});

describe("dictation in the message box", () => {
  it("adds what is said after typed text", async () => {
    await hear("the weather");
    await hear("The weather is sunny");
    expect(area().value).toBe("The weather is sunny");
  });

  it("keeps an edit made while talking, without repeating words", async () => {
    await hear("the weather is sunny");
    await type("The weather is great!");
    await hear("the weather is sunny my green");
    expect(area().value).toBe("The weather is great! my green");
    await hear("the weather is sunny my green frog");
    expect(area().value).toBe("The weather is great! my green frog");
    // Clearing the box while talking starts from nothing.
    await type("");
    await hear("the weather is sunny my green frog swims");
    expect(area().value).toBe("swims");
  });
});
