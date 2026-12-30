import { describe, expect, it } from "vitest";
import { chatName, NEW_CHAT_TITLE } from "../chat-title";

describe("chatName", () => {
  it("keeps a chat's own title", () => {
    expect(chatName("Pond plans", "write a file")).toBe("Pond plans");
  });

  it("names a new chat by its first message, as the database does", () => {
    expect(chatName(NEW_CHAT_TITLE, "  Say\n hello ")).toBe("Say hello");
    expect(
      chatName(NEW_CHAT_TITLE, "In the workspace, write hello.py that prints the numbers"),
    ).toBe("In the workspace, write hello.py that prints…");
    expect(chatName("", "🐸".repeat(60))).toBe(`${"🐸".repeat(48)}…`);
    expect(chatName(NEW_CHAT_TITLE, "")).toBe(NEW_CHAT_TITLE);
  });
});
