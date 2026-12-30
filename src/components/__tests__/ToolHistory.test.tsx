import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Message } from "../../types";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { ToolHistory } from "../ToolHistory";

const ch = (cp: number) => String.fromCodePoint(cp);
const [RLO, PDF, ZWSP] = [ch(0x202e), ch(0x202c), ch(0x200b)];
const DIRECTION = /[\u202A-\u202E\u2066-\u2069]/;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function call(command: string, result: string): Message[] {
  return [
    {
      conversation_id: 1,
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command }) } },
      ],
    },
    { conversation_id: 1, role: "tool", tool_call_id: "c1", content: result },
  ] as unknown as Message[];
}

function openBoth() {
  const toggles = [...host.querySelectorAll<HTMLButtonElement>(".tool-history-toggle")];
  act(() => toggles[0].click());
  act(() => toggles[1].click());
}

describe("ToolHistory", () => {
  it("shows hidden characters in a call's arguments and result as marks", () => {
    act(() =>
      root.render(
        <ToolHistory messages={call(`echo ${RLO}hs.x${PDF}`, `done${ZWSP} ${RLO}kO`)} onClose={() => {}} />,
      ),
    );
    openBoth();
    const args = host.querySelector(".tool-history-args")!;
    const result = host.querySelector(".tool-history-result")!;
    const labels = (el: Element) =>
      [...el.querySelectorAll(".agent-hidden-char")].map((m) => m.textContent);
    expect(labels(args)).toEqual(["⟦RLO⟧", "⟦PDF⟧"]);
    expect(labels(result)).toEqual(["⟦ZWSP⟧", "⟦RLO⟧"]);
    expect(DIRECTION.test(host.textContent ?? "")).toBe(false);
    expect(host.textContent).not.toContain(ZWSP);
  });

  it("shows an ordinary call as it is", () => {
    act(() => root.render(<ToolHistory messages={call("ls -la", "two files")} onClose={() => {}} />));
    openBoth();
    expect(host.querySelector(".tool-history-name")!.textContent).toBe("run_shell");
    expect(host.querySelector(".tool-history-args")!.textContent).toContain('"command": "ls -la"');
    expect(host.querySelector(".tool-history-result")!.textContent).toBe("two files");
    expect(host.querySelector(".agent-hidden-char")).toBeNull();
  });
});
