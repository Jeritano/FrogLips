import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../../lib/tauri-api", () => ({ api: {} }));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { APPROVAL_ARM_MS, ToolApprovalDialog } from "../ToolApprovalDialog";
import { useApprovalQueue, type ApprovalQueue } from "../../hooks/useApprovalQueue";
import type { ConfirmDecision } from "../../lib/agent-loop/types";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const allow = () => q('[data-testid="agent-confirm-allow"]') as HTMLButtonElement;

/** Renders the queue and its dialog the way the chat window does. */
function Harness({
  onQueue,
  cloudProvider,
}: {
  onQueue: (q: ApprovalQueue) => void;
  cloudProvider?: string | null;
}) {
  const approvals = useApprovalQueue();
  useEffect(() => {
    onQueue(approvals);
  });
  return approvals.current ? (
    <ToolApprovalDialog
      key={approvals.current.id}
      request={approvals.current}
      waiting={approvals.waiting}
      workspaceRoot="/w"
      onDecide={(d) => approvals.current && approvals.settle(approvals.current.id, d)}
      cloudProvider={cloudProvider}
    />
  ) : null;
}

function mount(cloudProvider?: string | null): { queue: () => ApprovalQueue } {
  let latest: ApprovalQueue | null = null;
  act(() =>
    root.render(
      <Harness onQueue={(x) => (latest = x)} cloudProvider={cloudProvider} />,
    ),
  );
  return { queue: () => latest! };
}

describe("ToolApprovalDialog", () => {
  it("warns that a screenshot goes to the cloud provider, and only then", () => {
    const cloud = mount("Ollama Cloud");
    act(() => void cloud.queue().request("cu_screenshot", {}, "normal"));
    expect(q('[data-testid="cu-cloud-warning"]')?.textContent).toContain(
      "Ollama Cloud",
    );
    act(() => root.unmount());
    root = createRoot(host);
    const local = mount(null);
    act(() => void local.queue().request("cu_screenshot", {}, "normal"));
    expect(q('[data-testid="agent-confirm-modal"]')).not.toBeNull();
    expect(q('[data-testid="cu-cloud-warning"]')).toBeNull();
  });

  it("shows the whole command with its second line, and the working folder", () => {
    const { queue } = mount();
    const command = "echo first # comment\necho second";
    act(() => void queue().request("run_shell", { command }, "normal"));
    const shown = q('[data-testid="agent-confirm-field-command"]')!.textContent;
    expect(shown).toBe(command);
    expect(q('[data-testid="agent-confirm-field-cwd"]')!.textContent).toBe("/w");
  });

  it("makes hidden characters visible and warns about them", () => {
    const { queue } = mount();
    act(() => void queue().request("run_shell", { command: "ls\u202Etxt.exe" }, "normal"));
    expect(q('[data-testid="agent-confirm-field-command"]')!.textContent).toBe(
      "ls⟦RLO⟧txt.exe",
    );
    expect(q('[data-testid="agent-confirm-hidden"]')).not.toBeNull();
  });

  it("keeps Allow inactive for a moment after a request appears", async () => {
    const { queue } = mount();
    let decision: ConfirmDecision | null = null;
    act(() => {
      void queue()
        .request("task_create", { command: "make" }, "normal")
        .then((d) => (decision = d));
    });
    expect(allow().disabled).toBe(true);
    act(() => allow().click());
    expect(decision).toBeNull();
    act(() => vi.advanceTimersByTime(APPROVAL_ARM_MS));
    expect(allow().disabled).toBe(false);
    await act(async () => allow().click());
    expect(decision).toMatchObject({ approve: true, reason: "user_allow" });
  });

  it("answers requests in order, each with its own answer", async () => {
    const { queue } = mount();
    const got: string[] = [];
    act(() => {
      void queue()
        .request("run_shell", { command: "first" }, "normal", {
          origin: { kind: "chat", label: "Main" },
        })
        .then((d) => got.push(`first:${d.approve}`));
      void queue()
        .request("run_code", { language: "python", code: "second" }, "normal", {
          origin: { kind: "subagent", label: "research", parent: { kind: "chat", label: "Main" } },
        })
        .then((d) => got.push(`second:${d.approve}`));
    });
    expect(q('[data-testid="agent-confirm-origin"]')!.textContent).toContain(
      'the chat "Main" · 1 more waiting',
    );
    act(() => vi.advanceTimersByTime(APPROVAL_ARM_MS));
    await act(async () => q('[data-testid="agent-confirm-deny"]')!.click());
    // The second request mounts fresh, inactive again, naming its source.
    expect(q('[data-testid="agent-confirm-field-code"]')!.textContent).toBe("second");
    expect(q('[data-testid="agent-confirm-origin"]')!.textContent).toContain("a subagent");
    expect(allow().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(APPROVAL_ARM_MS));
    await act(async () => allow().click());
    expect(got).toEqual(["first:false", "second:true"]);
  });

  it("withdraws a request when its run stops, and Stop answers every one", async () => {
    const { queue } = mount();
    const ctrl = new AbortController();
    const got: string[] = [];
    act(() => {
      void queue()
        .request("run_shell", { command: "a" }, "normal", { signal: ctrl.signal })
        .then((d) => got.push(`a:${d.reason}`));
      void queue()
        .request("run_shell", { command: "b" }, "normal")
        .then((d) => got.push(`b:${d.reason}`));
    });
    await act(async () => ctrl.abort());
    expect(q('[data-testid="agent-confirm-field-command"]')!.textContent).toBe("b");
    await act(async () => queue().settleAll({ approve: false, reason: "aborted" }));
    expect(q('[data-testid="agent-confirm-modal"]')).toBeNull();
    expect(got).toEqual(["a:aborted", "b:aborted"]);
  });

  it("offers run-wide choices only where the run will honour them", () => {
    const { queue } = mount();
    const egress = { key: "x.test", host: "x.test", url: "https://x.test/?d=1" };
    act(() => {
      void queue().request("web_fetch", { url: egress.url }, "normal", { egress });
    });
    expect(q('[data-testid="agent-confirm-trust-run"]')).not.toBeNull();
    expect(q('[data-testid="agent-confirm-egress"]')!.textContent).toMatch(/headers or/);
    act(() => void queue().settleAll({ approve: false, reason: "aborted" }));
    act(() => {
      void queue().request("web_fetch", { url: egress.url }, "normal", {
        egress,
        offersRunChoices: false,
      });
    });
    expect(q('[data-testid="agent-confirm-trust-run"]')).toBeNull();
    // Allowing the site for the run still works from there.
    expect(q('[data-testid="agent-confirm-allow-host"]')).not.toBeNull();
  });

  it("needs the acknowledgement for destructive calls", () => {
    const { queue } = mount();
    act(() => void queue().request("delete_path", { path: "/w/x" }, "destructive"));
    act(() => vi.advanceTimersByTime(APPROVAL_ARM_MS));
    expect(allow().disabled).toBe(true);
    const ack = q(".agent-confirm-ack input") as HTMLInputElement;
    act(() => ack.click());
    expect(allow().disabled).toBe(false);
  });

  it("says a delete removes a link itself, not what it points to", () => {
    const { queue } = mount();
    act(() => void queue().request("delete_path", { path: "/w/build" }, "destructive"));
    const chip = q('[data-testid="agent-confirm-delete"]');
    expect(chip?.textContent).toContain("/w/build");
    expect(chip?.textContent).toContain("only the link is removed");
  });
});
