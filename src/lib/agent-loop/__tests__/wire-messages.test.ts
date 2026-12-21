import { describe, expect, it } from "vitest";
import type { Message } from "../../../types";
import { WireMessages, wireHistory } from "../wire-messages";

const idOf = (s: string) => /<untrusted-data id="([0-9a-f]+)"/.exec(s)?.[1];

function history(): Message[] {
  return [
    { id: 11, conversation_id: 4, role: "user", content: "read both" },
    {
      id: 12,
      conversation_id: 4,
      role: "tool",
      tool_call_id: "call_0",
      tool_name: "web_fetch",
      content: "first page",
    },
    {
      id: 13,
      conversation_id: 4,
      role: "tool",
      tool_call_id: "call_0",
      tool_name: "read_file",
      content: "second file",
    },
  ];
}

describe("wire fence ids", () => {
  it("keeps a row's fence on every later plain send", () => {
    // Fresh objects each time, as a re-rendered history would hand over.
    const a = wireHistory(history());
    const b = wireHistory(history());
    expect(b.map((m) => m.content)).toEqual(a.map((m) => m.content));
    const later = wireHistory([...history(), { conversation_id: 4, role: "user", content: "next" }]);
    expect(later.slice(0, 3).map((m) => m.content)).toEqual(a.map((m) => m.content));
  });

  it("an agent run reuses the fence the plain send gave the row", () => {
    const plain = wireHistory(history());
    const run = new WireMessages().prepare(history());
    expect(run[1].content).toBe(plain[1].content);
  });

  it("gives different rows different fences, even with the same call id", () => {
    const [, first, second] = wireHistory(history());
    expect(idOf(first.content)).toBeTruthy();
    expect(idOf(second.content)).toBeTruthy();
    expect(idOf(first.content)).not.toBe(idOf(second.content));
    const other = wireHistory(history().map((m) => ({ ...m, conversation_id: 5 })));
    expect(idOf(other[1].content)).not.toBe(idOf(first.content));
  });
});
