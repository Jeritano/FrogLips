import { describe, expect, it } from "vitest";
import { pruneQueue, senderStillAllowed, type Inbound } from "../messaging-gateway-core";
import type { MessagingConfig } from "../../types";

const msg = (channel: string, sender: string): Inbound => ({
  channel,
  target: "t",
  sender,
  senderName: sender,
  text: "hi",
});

describe("senderStillAllowed", () => {
  const cfg: MessagingConfig = {
    telegram: { enabled: true, allowed_user_ids: ["111"] },
    discord: { enabled: false, allowed_user_ids: ["222"] },
    email: { enabled: true, allowed_user_ids: ["Owner@Example.org"] },
  };

  it("allows an enabled channel's listed sender", () => {
    expect(senderStillAllowed(cfg, "telegram", "111")).toBe(true);
    expect(senderStillAllowed(cfg, "email", "owner@example.org")).toBe(true);
  });

  it("refuses a disabled channel, an unlisted sender, or no config", () => {
    expect(senderStillAllowed(cfg, "discord", "222")).toBe(false);
    expect(senderStillAllowed(cfg, "telegram", "999")).toBe(false);
    expect(senderStillAllowed(cfg, "slack", "U1")).toBe(false);
    expect(senderStillAllowed(null, "telegram", "111")).toBe(false);
  });
});

describe("pruneQueue", () => {
  it("drops messages whose channel was turned off or sender removed", () => {
    const queue = [msg("telegram", "111"), msg("telegram", "333"), msg("discord", "222")];
    const cfg: MessagingConfig = {
      telegram: { enabled: true, allowed_user_ids: ["111"] },
      discord: { enabled: false, allowed_user_ids: ["222"] },
    };
    expect(pruneQueue(queue, cfg)).toEqual([msg("telegram", "111")]);
  });
});
