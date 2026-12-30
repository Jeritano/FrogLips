import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * The "Folders commands may write to" row lists the folders, adds one only
 * through the native picker command (no path comes from the page) and
 * removes one by its stored path.
 */

const apiMocks = vi.hoisted(() => ({
  agentWriteFoldersList: vi.fn(async () => [
    { path: "/Users/u/site", refused: null as string | null },
  ]),
  agentWriteFoldersAdd: vi.fn(async () => [
    { path: "/Users/u/site", refused: null as string | null },
    { path: "/Users/u/data", refused: null as string | null },
  ]),
  agentWriteFoldersRemove: vi.fn(async (_path: string) => [] as never[]),
}));
vi.mock("../../lib/tauri-api", () => ({ api: apiMocks }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { WriteFoldersRow } from "../WriteFoldersRow";

describe("WriteFoldersRow", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function mount() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<WriteFoldersRow />);
    });
  }

  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (b) =>
        b.textContent === label || b.getAttribute("aria-label") === label,
    ) as HTMLButtonElement;

  it("lists the folders and adds one through the picker command", async () => {
    await mount();
    expect(container.textContent).toContain("/Users/u/site");
    await act(async () => {
      button("Add folder…").click();
    });
    expect(apiMocks.agentWriteFoldersAdd).toHaveBeenCalledWith();
    expect(container.textContent).toContain("/Users/u/data");
  });

  it("removes a folder by its path", async () => {
    await mount();
    await act(async () => {
      button("Remove /Users/u/site").click();
    });
    expect(apiMocks.agentWriteFoldersRemove).toHaveBeenCalledWith(
      "/Users/u/site",
    );
    expect(container.textContent).toContain("(none)");
  });

  it("shows why a folder can't be added", async () => {
    apiMocks.agentWriteFoldersAdd.mockRejectedValueOnce(
      "Commands can't be allowed to write in /Users/u: it is the home folder",
    );
    await mount();
    await act(async () => {
      button("Add folder…").click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "home folder",
    );
  });
});
