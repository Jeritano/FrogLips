import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  status: vi.fn(async () => ({
    workspace_root: null as string | null,
    unavailable: "/Volumes/Work/proj" as string | null,
  })),
  listeners: new Set<(e: { payload: unknown }) => void>(),
}));
vi.mock("../../lib/tauri-api", () => ({
  api: { agentWorkspaceStatus: h.status },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    if (name === "workspace-changed") h.listeners.add(cb);
    return () => h.listeners.delete(cb);
  }),
}));

import { useWorkspaceRoot, useWorkspaceStatus } from "../useWorkspaceRoot";

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

async function render(): Promise<{ text: () => string }> {
  const el = document.createElement("div");
  function Probe() {
    const st = useWorkspaceStatus();
    const r = useWorkspaceRoot();
    return (
      <span>
        {st === undefined
          ? "loading"
          : `${st.workspace_root ?? "-"}|${st.unavailable ?? "-"}|${r ?? "-"}`}
      </span>
    );
  }
  root = createRoot(el);
  await act(async () => root!.render(<Probe />));
  await act(async () => {
    await Promise.resolve();
  });
  return { text: () => el.textContent ?? "" };
}

describe("useWorkspaceStatus", () => {
  it("tells an unavailable folder apart from no folder, and follows its return", async () => {
    const view = await render();
    expect(view.text()).toBe("-|/Volumes/Work/proj|-");
    await act(async () => {
      for (const cb of h.listeners) {
        cb({ payload: { workspace_root: "/Volumes/Work/proj", unavailable: null } });
      }
    });
    expect(view.text()).toBe("/Volumes/Work/proj|-|/Volumes/Work/proj");
  });
});
