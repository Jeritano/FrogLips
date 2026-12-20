/* ── Messaging gateway: queue + permission rules ────────────────────────────
 *
 * Pure helpers used by useMessagingGateway. A queued or running remote run is
 * only worth finishing while its channel is still enabled and its sender is
 * still on that channel's allowlist; these helpers answer that question from
 * the current settings so the hook can drop or cancel work the moment the user
 * turns a channel off or removes a sender.
 */

import type { MessagingConfig } from "../types";

/** One accepted inbound message (mirrors the Rust `Inbound` event). */
export interface Inbound {
  channel: string;
  target: string;
  sender: string;
  senderName: string;
  text: string;
}

/** Most messages waiting for a run at once; newer ones are dropped. */
export const QUEUE_CAP = 50;
/** Longest a single remote run may take before it is stopped. */
export const RUN_DEADLINE_MS = 5 * 60_000;

type ChannelCfg = { enabled?: boolean; allowed_user_ids?: string[] } | undefined;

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

/** Queue with every message whose channel or sender is no longer allowed
 *  removed. */
export function pruneQueue(
  queue: Inbound[],
  messaging: MessagingConfig | null | undefined,
): Inbound[] {
  return queue.filter((m) => senderStillAllowed(messaging, m.channel, m.sender));
}
