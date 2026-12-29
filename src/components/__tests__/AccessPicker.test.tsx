import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settingsSet = vi.hoisted(() => vi.fn(async (p: unknown) => p));
vi.mock("../../lib/tauri-api", () => ({ api: { settingsSet } }));

import { AccessPicker, withAccess } from "../AccessPicker";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  settingsSet.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<AccessPicker workspaceRoot="/p" />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const q = <T extends Element>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const choose = (v: string) =>
  act(async () => {
    const s = q<HTMLSelectElement>("agent-access-select")!;
    s.value = v;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("AccessPicker", () => {
  it("asks first until the person confirms the risk", async () => {
    expect(q<HTMLSelectElement>("agent-access-select")!.value).toBe("ask");
    await choose("project");
    expect(settingsSet).not.toHaveBeenCalled();
    expect(q("agent-access-confirm")!.textContent).toContain("The risk:");
    await act(async () => q<HTMLButtonElement>("agent-access-confirm-yes")!.click());
    expect(settingsSet).toHaveBeenCalledWith({
      agent_full_access: { everywhere: false, projects: ["/p"] },
    });
    expect(q("agent-access-confirm")).toBeNull();
  });

  it("changes one project and leaves the others", () => {
    const saved = { everywhere: false, projects: ["/a", "/p/"] };
    expect(withAccess(saved, "/p", "ask")).toEqual({ everywhere: false, projects: ["/a"] });
    expect(withAccess(saved, "/b", "project").projects).toEqual(["/a", "/p/", "/b"]);
    expect(withAccess(saved, null, "everywhere")).toEqual({ everywhere: true, projects: ["/a", "/p/"] });
    expect(withAccess({ everywhere: true }, null, "ask")).toEqual({ everywhere: false, projects: [] });
  });
});
