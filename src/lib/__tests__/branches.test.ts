import { describe, expect, it } from "vitest";
import { topOfBranches } from "../branches";

const chats = [
  { id: 1, parent_conv_id: null },
  { id: 2, parent_conv_id: 1 },
  { id: 3, parent_conv_id: 2 },
  { id: 5, parent_conv_id: 4 },
  { id: 6, parent_conv_id: 7 },
  { id: 7, parent_conv_id: 6 },
];

describe("topOfBranches", () => {
  it("walks up to the original chat", () => {
    expect(topOfBranches(3, chats)).toBe(1);
    expect(topOfBranches(1, chats)).toBe(1);
  });
  it("stops at a deleted parent and at a loop", () => {
    expect(topOfBranches(5, chats)).toBe(5);
    expect([6, 7]).toContain(topOfBranches(6, chats));
  });
});
