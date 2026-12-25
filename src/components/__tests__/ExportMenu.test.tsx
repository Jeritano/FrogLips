import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../../types";

const { downloadText } = vi.hoisted(() => ({ downloadText: vi.fn() }));
vi.mock("../../lib/export", async (orig) => ({
  ...(await orig<typeof import("../../lib/export")>()),
  downloadText,
}));

import { ExportMenu } from "../ExportMenu";

const conversation: Conversation = {
  id: 1,
  title: "Pond plan",
  model: null,
  created_at: 0,
};
const messages: Message[] = [
  { conversation_id: 1, role: "user", content: "hi" },
];

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const show = (open: boolean) =>
  act(async () =>
    root.render(
      <ExportMenu
        conversation={conversation}
        messages={messages}
        open={open}
        onToggle={() => {}}
        onClose={onClose}
        disabled={false}
      />,
    ),
  );
const q = (id: string) => host.querySelector(`[data-testid=${id}]`);

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("ExportMenu", () => {
  it("closes on Escape and on a click outside, not on one inside", async () => {
    await show(true);
    q("export-menu")!.dispatchEvent(
      new Event("pointerdown", { bubbles: true }),
    );
    expect(onClose).not.toHaveBeenCalled();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("says where the file went", async () => {
    await show(true);
    await act(async () => (q("export-plain") as HTMLButtonElement).click());
    expect(downloadText.mock.calls[0][1]).toBe("Pond_plan.md");
    await show(false);
    expect(q("export-saved")?.textContent).toContain("Pond_plan.md");
  });
});
