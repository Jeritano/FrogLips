/* ── Messaging gateway: queue + permission rules ────────────────────────────
 *
 * Pure helpers used by useMessagingGateway. A queued or running remote run is
 * only worth finishing while its channel is still enabled, its sender is
 * still on that channel's allowlist and, for a group room, the channel still
 * answers in groups; these helpers answer that question from the current
 * settings so the hook can drop or cancel work the moment the user turns a
 * channel or its group answers off or removes a sender.
 */

import type { MessagingConfig } from "../types";

/** One accepted inbound message (mirrors the Rust `Inbound` event). */
export interface Inbound {
  channel: string;
  target: string;
  sender: string;
  senderName: string;
  text: string;
  /** False for a group room, where everyone in the room reads the reply. */
  isDirect: boolean;
  /** The id a reply to this message names; the reply is held to this
   *  message's kind (direct or group). */
  replyTo: string;
}

/** Most messages waiting for a run at once; newer ones are dropped. */
export const QUEUE_CAP = 50;
/** Longest a single remote run may take before it is stopped. */
export const RUN_DEADLINE_MS = 5 * 60_000;

type ChannelCfg =
  | { enabled?: boolean; allowed_user_ids?: string[]; allow_groups?: boolean }
  | undefined;

function channelCfg(
  messaging: MessagingConfig | null | undefined,
  channel: string,
): ChannelCfg {
  return (messaging as Record<string, ChannelCfg> | null | undefined)?.[channel];
}

/** True while `channel` is enabled and `sender` is on its allowlist
 *  (email addresses compare case-insensitively). */
export function senderStillAllowed(
  messaging: MessagingConfig | null | undefined,
  channel: string,
  sender: string,
): boolean {
  const cfg = channelCfg(messaging, channel);
  if (cfg?.enabled !== true) return false;
  const ids = (cfg.allowed_user_ids ?? []).map((s) => s.trim()).filter(Boolean);
  if (channel === "email") {
    const s = sender.toLowerCase();
    return ids.some((id) => id.toLowerCase() === s);
  }
  return ids.includes(sender);
}

/** True while `m` may still be answered: its sender is still allowed and,
 *  unless it came as a direct message, its channel still answers in groups. */
export function stillAllowed(
  messaging: MessagingConfig | null | undefined,
  m: Inbound,
): boolean {
  if (!senderStillAllowed(messaging, m.channel, m.sender)) return false;
  return m.isDirect === true || channelCfg(messaging, m.channel)?.allow_groups === true;
}

/** Queue with every message that may no longer be answered removed. */
export function pruneQueue(
  queue: Inbound[],
  messaging: MessagingConfig | null | undefined,
): Inbound[] {
  return queue.filter((m) => stillAllowed(messaging, m));
}
