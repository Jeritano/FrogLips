import { describe, expect, it } from "vitest";
import {
  historyKey,
  historyStillAllowed,
  pruneQueue,
  senderStillAllowed,
  stillAllowed,
  type Inbound,
} from "../messaging-gateway-core";
import type { MessagingConfig } from "../../types";

const msg = (channel: string, sender: string, isDirect = true): Inbound => ({
  channel,
  target: isDirect ? "t" : "room",
  sender,
  senderName: sender,
  text: "hi",
  isDirect,
  replyTo: "r1",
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

describe("group rooms", () => {
  const on: MessagingConfig = {
    slack: { enabled: true, allowed_user_ids: ["U1"], allow_groups: true },
  };
  const off: MessagingConfig = {
    slack: { enabled: true, allowed_user_ids: ["U1"], allow_groups: false },
  };

  it("are answered only while the channel answers in groups", () => {
    expect(stillAllowed(on, msg("slack", "U1", false))).toBe(true);
    expect(stillAllowed(off, msg("slack", "U1", false))).toBe(false);
    expect(stillAllowed({ slack: { enabled: true, allowed_user_ids: ["U1"] } }, msg("slack", "U1", false))).toBe(false);
    // Direct messages from the same sender keep going.
    expect(stillAllowed(off, msg("slack", "U1", true))).toBe(true);
    // A message with no room record counts as a group room.
    const unmarked = { ...msg("slack", "U1"), isDirect: undefined } as unknown as Inbound;
    expect(stillAllowed(off, unmarked)).toBe(false);
  });

  it("queued group work is dropped when group answers are turned off", () => {
    const queue = [msg("slack", "U1", false), msg("slack", "U1", true)];
    expect(pruneQueue(queue, on)).toEqual(queue);
    expect(pruneQueue(queue, off)).toEqual([msg("slack", "U1", true)]);
  });
});

describe("remote histories", () => {
  it("keep a direct conversation to its sender and a group room to the room", () => {
    const a = msg("matrix", "@a:hs");
    const b = msg("matrix", "@b:hs");
    // The same room, private with one person and later with another.
    expect(historyKey(a)).not.toBe(historyKey(b));
    expect(historyKey(a)).toBe(historyKey({ ...a, text: "again", replyTo: "r2" }));
    expect(historyKey(a)).not.toBe(historyKey({ ...a, isDirect: false, target: "t" }));
    const g1 = msg("matrix", "@a:hs", false);
    const g2 = msg("matrix", "@b:hs", false);
    expect(historyKey(g1)).toBe(historyKey(g2));
    // Ids with separators in them do not run into another conversation's key.
    const direct = { ...msg("matrix", "@a:group"), target: "!r:hs" };
    const group = { ...msg("matrix", "@a:hs", false), target: "!r:hs:direct:@a" };
    expect(historyKey(direct)).not.toBe(historyKey(group));
  });

  it("are forgotten once anyone who wrote in them is no longer allowed", () => {
    const cfg = (ids: string[]): MessagingConfig => ({
      slack: { enabled: true, allowed_user_ids: ids, allow_groups: true },
    });
    const h = { owner: msg("slack", "U2", false), senders: new Set(["U1", "U2"]), msgs: [] };
    expect(historyStillAllowed(cfg(["U1", "U2"]), h)).toBe(true);
    // The latest speaker is still allowed; the earlier one is not.
    expect(historyStillAllowed(cfg(["U2"]), h)).toBe(false);
    expect(historyStillAllowed(cfg(["U1"]), h)).toBe(false);
    expect(
      historyStillAllowed(
        { slack: { enabled: true, allowed_user_ids: ["U1", "U2"], allow_groups: false } },
        h,
      ),
    ).toBe(false);
  });
});
