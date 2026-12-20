import { describe, expect, it } from "vitest";
import { turnHasExternalContent } from "../auto-memory-trust";
import type { ChatImage, Message } from "../../types";

const img: ChatImage = { base64: "AAAA", mime: "image/png", size_bytes: 3 };

describe("turnHasExternalContent", () => {
  it("treats an image attached to this turn as external content", () => {
    expect(turnHasExternalContent({ text: "what does this say?", history: [], images: [img] })).toBe(
      true,
    );
  });

  it("treats an image on an earlier user row as external content", () => {
    const history: Message[] = [
      { conversation_id: 1, role: "user", content: "look", images: [img] },
      { conversation_id: 1, role: "assistant", content: "ok" },
    ];
    expect(turnHasExternalContent({ text: "remember that", history })).toBe(true);
  });

  it("keeps a typed-only chat trusted", () => {
    const history: Message[] = [
      { conversation_id: 1, role: "user", content: "I like tea", images: [] },
      { conversation_id: 1, role: "assistant", content: "Noted." },
    ];
    expect(turnHasExternalContent({ text: "and coffee too", history, images: [] })).toBe(false);
  });
});
