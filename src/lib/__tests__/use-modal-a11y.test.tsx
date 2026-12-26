import { expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useModalA11y } from "../use-modal-a11y";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Modal({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  return <div ref={ref} />;
}

it("Escape closes only the topmost modal", async () => {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const lower = vi.fn();
  const upper = vi.fn();
  const show = (both: boolean) =>
    act(async () =>
      root.render(
        <>
          <Modal onClose={lower} />
          {both && <Modal onClose={upper} />}
        </>,
      ),
    );
  const escape = () =>
    act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
  await show(false);
  await show(true);
  await escape();
  expect([lower.mock.calls.length, upper.mock.calls.length]).toEqual([0, 1]);
  await show(false);
  await escape();
  expect(lower).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
