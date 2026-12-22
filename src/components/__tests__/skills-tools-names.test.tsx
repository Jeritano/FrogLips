// The Skills & Tools hub shows each skill's own on/off state, whatever the
// skill is called.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  setEnabled: vi.fn(async (_n: string, _on: boolean) => undefined),
}));

const skill = (id: number, name: string, enabled: boolean) => ({
  id,
  name,
  description: `skill ${name}`,
  source_path: `/sk/${id}`,
  enabled,
  pinned: false,
  category: "General",
});

vi.mock("../../lib/tauri-api", () => {
  const known: Record<string, unknown> = {
    claudeSkillList: async () => [
      skill(1, "constructor", false),
      skill(2, "toString", false),
      skill(3, "notes", true),
    ],
    claudeSkillSetEnabled: h.setEnabled,
    getSettings: async () => ({}),
  };
  // Every other call answers with nothing.
  const api = new Proxy(known, {
    get: (t, k: string) => (k in t ? t[k] : async () => null),
    has: () => true,
  });
  return { api };
});

import { SkillsToolsView } from "../SkillsToolsView";

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<SkillsToolsView />));
  for (let i = 0; i < 5; i++) await act(async () => Promise.resolve());
}

const toggle = (name: string) =>
  document.querySelector(`[data-testid="st-skill-toggle-${name}"]`) as HTMLButtonElement;

describe("skill switches", () => {
  it("show a turned-off skill named like an object member as off", async () => {
    await mount();
    expect(toggle("constructor").getAttribute("aria-checked")).toBe("false");
    expect(toggle("toString").getAttribute("aria-checked")).toBe("false");
    expect(toggle("notes").getAttribute("aria-checked")).toBe("true");
  });

  it("turn such a skill on when clicked", async () => {
    await mount();
    await act(async () => toggle("constructor").click());
    expect(h.setEnabled).toHaveBeenCalledWith("constructor", true);
    expect(toggle("constructor").getAttribute("aria-checked")).toBe("true");
  });
});
