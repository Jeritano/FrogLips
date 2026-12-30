import { describe, expect, it } from "vitest";

import type { Message } from "../../types";
import { joinUserTurns, toOpenAiMessages } from "../openai-messages";

const msg = (role: Message["role"], content: string, more = {}): Message =>
  ({ role, content, ...more }) as Message;

describe("messages in turns", () => {
  it("sends a question asked again after a failed reply as one message", () => {
    const sent = toOpenAiMessages([
      msg("system", "s"),
      msg("user", "first"),
      msg("user", "again"),
      msg("assistant", "a"),
      msg("user", "next"),
    ]);
    expect(sent).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "first\n\nagain" },
      { role: "assistant", content: "a" },
      { role: "user", content: "next" },
    ]);
  });

  it("keeps the pictures of both messages", () => {
    const picture = (base64: string) => ({
      images: [{ mime: "image/png", base64 }],
    });
    const sent = toOpenAiMessages([
      msg("user", "one", picture("AA")),
      msg("user", "", picture("BB")),
    ]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toMatch(/one.*AA.*BB/);
  });

  it("leaves tool results and the given messages alone", () => {
    const given = [
      msg("user", "a"),
      msg("user", "b"),
      msg("tool", "1"),
      msg("tool", "2"),
    ];
    const joined = joinUserTurns(given);
    expect(joined.map((m) => m.content)).toEqual(["a\n\nb", "1", "2"]);
    expect(given.map((m) => m.content)).toEqual(["a", "b", "1", "2"]);
  });
});
