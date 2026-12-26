import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../../types";

const { saveTextFile } = vi.hoisted(() => ({ saveTextFile: vi.fn() }));
vi.mock("../../lib/save-text-file", () => ({
  saveTextFile,
  saveErrorText: (e: unknown) => `Couldn't save the file: ${e}`,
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

  it("saves through the save dialog and says where the file went", async () => {
    saveTextFile.mockResolvedValue("/tmp/out/Pond_plan.md");
    await show(true);
    await act(async () => (q("export-plain") as HTMLButtonElement).click());
    expect(saveTextFile.mock.calls[0][0]).toBe("Pond_plan.md");
    expect(saveTextFile.mock.calls[0][1]).toContain("# Pond plan");
    await show(false);
    expect(q("export-saved")?.textContent).toContain("/tmp/out/Pond_plan.md");
  });

  it("claims nothing when the dialog is closed, and reports a failed write", async () => {
    saveTextFile.mockResolvedValueOnce(null);
    await show(true);
    await act(async () => (q("export-plain") as HTMLButtonElement).click());
    await show(false);
    expect(q("export-saved")).toBeNull();
    saveTextFile.mockRejectedValueOnce("disk full");
    await show(true);
    await act(async () => (q("export-plain") as HTMLButtonElement).click());
    await show(false);
    expect(q("export-failed")?.textContent).toContain("disk full");
    expect(q("export-saved")).toBeNull();
  });
});
