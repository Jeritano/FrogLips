/** Unticking one tool keeps every other tool allowed. */
import { describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentSettings } from "../../hooks/useAgentSettings";

vi.mock("../McpSettings", () => ({ McpSettings: () => null }));
vi.mock("../CustomBackendsSettings", () => ({
  CustomBackendsSettings: () => null,
}));
vi.mock("../AuditLog", () => ({ AuditLog: () => null }));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettingsField: (pick: (s: unknown) => unknown) => pick({}),
  useUpdateSettings: () => async () => {},
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { AgentSettingsPanel } from "../AgentSettingsPanel";
import { TOOL_REGISTRY } from "../../lib/agent-loop/tool-registry";

let allowed: string[] = [];
function Harness() {
  const [allowlist, setAllowlist] = useState<string[]>([]);
  allowed = allowlist;
  const agent = {
    allowlist,
    toggleAllowed: (name: string) =>
      setAllowlist((prev) =>
        prev.includes(name)
          ? prev.filter((n) => n !== name)
          : [...prev, name],
      ),
    resetAllowlist: () => setAllowlist([]),
    approvedShellPrefixes: [],
  } as unknown as AgentSettings;
  return (
    <AgentSettingsPanel
      agent={agent}
      workspaceRoot={null}
      workspaceErr={null}
      updateMsg={null}
      onChooseWorkspace={() => {}}
      onClearWorkspace={() => {}}
      onCheckUpdates={() => {}}
    />
  );
}

describe("AgentSettingsPanel tool grid", () => {
  it("unticking one tool allows all the others", async () => {
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    await act(async () => root.render(<Harness />));
    const tick = [...box.querySelectorAll("label.agent-tool-pill")]
      .find((l) => l.textContent === "run_shell")!
      .querySelector("input")!;
    await act(async () => tick.click());
    expect(tick.checked).toBe(false);
    expect(allowed).not.toContain("run_shell");
    expect(allowed).toHaveLength(TOOL_REGISTRY.length);
    expect(allowed).toContain("mcp__*");
    await act(async () => root.unmount());
    box.remove();
  });
});
