import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Turn } from "../../lib/roundtable/types";

const mocks = vi.hoisted(() => ({
  save: vi.fn(async (_o: { defaultPath: string }) => "/Users/me/work/a.py"),
  api: {
    agentWorkspaceStatus: vi.fn(async () => ({
      workspace_root: "/Users/me/work",
    })),
    roundtableSaveFile: vi.fn(async () => undefined),
  },
}));
vi.mock("../../lib/tauri-api", () => ({ api: mocks.api }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { Transcript } from "../roundtable/Transcript";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

it("wraps, copies and saves the code in a turn", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const turn = {
    id: "t1",
    speaker: "Ann",
    color: "#22c55e",
    text: "Try this:\n\n```\nprint(1)\n```",
    status: "done",
    kind: "seat",
  } as Turn;
  await act(async () =>
    root.render(<Transcript turns={[turn]} empty="Nothing yet." />),
  );
  const press = async (selector: string) => {
    const button = box.querySelector<HTMLElement>(selector)!;
    await act(async () => button.click());
    return button;
  };

  await press(".code-wrap-btn");
  expect(box.querySelector(".code-block")!.classList).toContain("wrap");

  const copy = await press(".code-copy-btn");
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("print(1)"));
  expect(copy.textContent).toBe("Copied");

  const save = await press(".code-download-btn");
  await vi.waitFor(() => expect(save.textContent).toBe("Saved"));
  expect(mocks.save).toHaveBeenCalledWith(
    expect.objectContaining({ defaultPath: "/Users/me/work/snippet.txt" }),
  );
  expect(mocks.api.roundtableSaveFile).toHaveBeenCalledWith(
    "/Users/me/work/a.py",
    expect.stringContaining("print(1)"),
  );
});
