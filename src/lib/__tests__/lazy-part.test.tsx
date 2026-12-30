import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../diagnostics", () => ({ logDiag: vi.fn() }));

import { logDiag } from "../diagnostics";
import { lazyPart } from "../lazy-part";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Takes the focus when it opens, like the app's dialogs. */
function Panel({ text }: { text: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <button ref={ref}>{text}</button>;
}

let root: Root;
let box: HTMLElement;
beforeEach(() => {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

describe("a part loaded apart from its page", () => {
  it("is drawn in the same step as the click once it was fetched", async () => {
    const load = vi.fn(async () => Panel);
    const Part = lazyPart(load);
    await Part.preload();
    act(() => {
      flushSync(() => root.render(<Part text="one" />));
      expect(box.textContent).toBe("one");
    });
    expect(document.activeElement).toBe(box.querySelector("button"));
    act(() => root.render(<Part text="two" />));
    expect(box.textContent).toBe("two");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("is drawn when it arrives, if it was opened before", async () => {
    let arrive!: (c: typeof Panel) => void;
    const Part = lazyPart<{ text: string }>(
      () => new Promise((r) => (arrive = r)),
    );
    await act(async () => root.render(<Part text="one" />));
    expect(box.innerHTML).toBe("");
    await act(async () => arrive(Panel));
    expect(box.textContent).toBe("one");
  });

  it("can be opened again after a failed load", async () => {
    const load = vi
      .fn<() => Promise<typeof Panel>>()
      .mockRejectedValueOnce(new Error("gone"))
      .mockResolvedValue(Panel);
    const Part = lazyPart(load);
    await act(async () => root.render(<Part text="one" />));
    expect(box.innerHTML).toBe("");
    expect(logDiag).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    await act(async () => root.render(<Part text="one" />));
    expect(box.textContent).toBe("one");
  });
});
