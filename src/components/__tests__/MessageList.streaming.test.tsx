// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const render = vi.hoisted(() => vi.fn());
vi.mock("../../lib/markdown", async (original) => {
  const real = await original<typeof import("../../lib/markdown")>();
  render.mockImplementation(real.renderMarkdown);
  return { ...real, renderMarkdown: render };
});

import { MessageList } from "../MessageList";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
  render.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
});

const show = (streaming: string) =>
  act(async () => {
    root.render(
      <MessageList messages={[]} conversationId={1} streaming={streaming} />,
    );
  });
const drawn = () => [...box.querySelectorAll(".streaming-prefix")];

describe("a reply that is still coming in", () => {
  it("does not draw finished text again", async () => {
    const long = "some **text** ".repeat(400);
    const text = `${long}\n\nsecond\n\nthird`;
    await show(text);
    const [first, second] = drawn();
    const bold = first.querySelector("strong");
    expect(second.textContent?.trim()).toBe("second");
    render.mockClear();

    await show(`${text} goes on`);
    expect(render).not.toHaveBeenCalled();
    expect(drawn()[1].firstChild).toBe(second.firstChild);

    await show(`${text} goes on\n\nfourth`);
    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0][0]).not.toContain("some **text**");
    expect(drawn()[0].querySelector("strong")).toBe(bold);
    expect(box.textContent).toContain("goes on");
    expect(box.textContent).toContain("fourth");
  });

  it("shows the reasoning apart from the answer", async () => {
    await show("<think>let me see");
    expect(box.querySelector("details")?.open).toBe(true);
    await show("<think>let me see</think>\n\nIt is **4**.\n\n");
    expect(box.querySelector("details")?.open).toBe(false);
    expect(drawn()[0].textContent?.trim()).toBe("It is 4.");
  });
});
