/**
 * The questions asked once before a manual run: a card whose shell commands or
 * MCP tools run without asking cannot be approved until it may reach any site.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkflowCard } from "../../../types";
import { PreRunDialog, type PreRunCheck } from "../PreRunDialog";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function card(id: string, over: Partial<WorkflowCard> = {}): WorkflowCard {
  return {
    id,
    name: id,
    preset: "general",
    prompt: "p",
    tools: [],
    schedule: null,
    backend: null,
    x: 0,
    y: 0,
    ...over,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(given: Partial<PreRunCheck>) {
  const check = {
    arm: [],
    request: false,
    folder: [],
    web: [],
    direct: [],
    root: "/proj",
    ...given,
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const onApprove = vi.fn();
  await act(async () => {
    root!.render(
      <PreRunDialog
        check={{ ...check, approve: onApprove }}
        onApprove={onApprove}
        onCancel={vi.fn()}
      />,
    );
  });
  return onApprove;
}

const q = (el: string) => document.querySelector<HTMLInputElement>(`[data-testid=${el}]`)!;

async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("PreRunDialog", () => {
  it("cannot be approved until auto-approved shell cards may reach any site", async () => {
    const onApprove = await render({
      folder: [],
      web: [],
      direct: [card("Builder", { tools: ["run_shell"], unattended: true })],
      root: "/proj",
    });
    expect(document.body.textContent).toContain("Builder");
    const approve = q("wf-prerun-approve") as unknown as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await click(approve);
    expect(onApprove).not.toHaveBeenCalled();
    await click(q("wf-prerun-direct"));
    expect(approve.disabled).toBe(false);
    await click(approve);
    expect(onApprove).toHaveBeenCalledWith(false, "");
  });

  it("approves a run that only needs the folder and the web choice", async () => {
    const onApprove = await render({
      folder: [card("Auto", { unattended: true })],
      web: [{ card: card("Fetch", { tools: ["web_fetch"] }), local: false }],
      direct: [],
      root: "/proj",
    });
    expect(q("wf-prerun-direct")).toBeNull();
    await click(q("wf-prerun-any-site"));
    await click(q("wf-prerun-approve"));
    expect(onApprove).toHaveBeenCalledWith(true, "");
  });

  it("names the tools a card gets for this run and passes on the request", async () => {
    const onApprove = await render({
      arm: [
        {
          card: card("Brief", { nodeType: "critic", nodeConfig: { verifyCmd: "npm test" } }),
          tools: ["write_file", "edit_file"],
        },
      ],
      request: true,
      lastRequest: "Which frogs climb?",
    });
    expect(q("wf-prerun-arm").textContent).toContain("write_file, edit_file");
    expect(q("wf-prerun-arm").textContent).toContain("in this run only");
    expect(q("wf-prerun-arm").querySelector("pre")?.textContent).toBe("npm test");
    expect(q("wf-prerun-request").value).toBe("Which frogs climb?");
    await click(q("wf-prerun-approve"));
    expect(onApprove).toHaveBeenCalledWith(false, "Which frogs climb?");
  });
});
