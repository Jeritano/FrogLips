/* Text pasted or dropped into a text box during the app session, and the text
 * of files dropped or picked in the chat box. A host that appears in it does
 * not count as named by the user, and a message that holds pasted text counts
 * as outside content. Pasting a single link or host on its own is the same as
 * typing it. When a message is sent, what it held is recorded with the message
 * (`captureProvenance`), so a resend after a restart is judged the same way. */

import type { MessageProvenance } from "../../types";
import { canonicalHost, hostsIn } from "./hosts";
import { splitUserText } from "./outside-text";

export { UNKNOWN_PROVENANCE, parseProvenance } from "./outside-text";

const MAX_PASTES = 256;
/** Hosts kept across all pastes; older pastes go first, never the newest. */
const MAX_HOSTS_TOTAL = 32768;
/** A paste with more hosts than this makes every message that holds it name
 *  no sites. */
const HOSTS_PER_PASTE = 4096;
/** Hosts listed in a message's stored record; past this, no site counts. */
const MAX_RECORDED_HOSTS = 512;
const MARKS_PER_PASTE = 8;
/** Lines shorter than this are too common to tell a paste apart. */
const MARK_MIN = 16;
const MARK_MAX = 200;
const SHORT_PASTE_MIN = 8;
const LONE_LINK_MAX = 2048;

interface Paste {
  /** A few lines of the paste, to recognise it inside a message. */
  marks: string[];
  hosts: Set<string>;
  /** The paste held more hosts than a message record lists. */
  overflow: boolean;
}

/** Recent pastes and attachments, oldest first. */
const pastes: Paste[] = [];

function marksOf(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= MARK_MIN);
  if (lines.length === 0) {
    return text.length >= SHORT_PASTE_MIN ? [text.slice(0, MARK_MAX)] : [];
  }
  const step = Math.max(1, Math.floor(lines.length / MARKS_PER_PASTE));
  const out: string[] = [];
  for (let i = 0; i < lines.length && out.length < MARKS_PER_PASTE; i += step) {
    out.push(lines[i].slice(0, MARK_MAX));
  }
  return out;
}

const LONE_URL = /^https?:\/\/[^\s<>"'`)\]]+$/i;
const LONE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}\.?(?:[/?#][\x21-\x7e]*)?$/i;

/** True when the whole text is one link or host name and nothing else. */
function isLoneDestination(text: string): boolean {
  if (text.length > LONE_LINK_MAX) return false;
  // Letters, digits and visible ASCII only: no spaces of any kind, no
  // invisible or look-alike blank characters.
  if (!/^[\p{L}\p{N}\p{M}\x21-\x7e]+$/u.test(text)) return false;
  if (!LONE_URL.test(text) && !LONE_HOST.test(text)) return false;
  return hostsIn(text).length === 1;
}

function remember(entry: Paste): void {
  if (entry.marks.length === 0 && entry.hosts.size === 0) return;
  pastes.push(entry);
  let total = pastes.reduce((n, p) => n + p.hosts.size, 0);
  while (
    pastes.length > 1 &&
    (pastes.length > MAX_PASTES || total > MAX_HOSTS_TOTAL)
  ) {
    total -= pastes.shift()!.hosts.size;
  }
}

/** Every host in one paste is kept, however many there are; the newest paste
 *  is never dropped to make room. */
function hostsOf(text: string): { hosts: Set<string>; overflow: boolean } {
  const hosts = new Set(hostsIn(text));
  return { hosts, overflow: hosts.size > HOSTS_PER_PASTE };
}

export function recordPaste(raw: string): void {
  const text = String(raw ?? "").trim();
  if (!text) return;
  if (isLoneDestination(text)) {
    // One link or host on its own: the user picked that destination.
    const [h] = hostsIn(text);
    for (const p of pastes) p.hosts.delete(canonicalHost(h));
    return;
  }
  remember({ marks: marksOf(text), ...hostsOf(text) });
}

/** Record the text of a file dropped or picked in the chat box. Its hosts
 *  are not named by the user; the file block itself marks the message. */
export function recordAttachment(raw: string): void {
  const text = String(raw ?? "");
  if (!text.trim()) return;
  remember({ marks: [], ...hostsOf(text) });
}

/** True when `host` (canonical form) appeared inside pasted or attached text. */
export function isPastedHost(host: string): boolean {
  return pastes.some((p) => p.hosts.has(host));
}

function pastesHeldBy(text: string): Paste[] {
  if (!text) return [];
  return pastes.filter((p) => p.marks.some((m) => text.includes(m)));
}

/** True when `text` contains part of something pasted this session. */
export function holdsPastedText(text: string): boolean {
  return pastesHeldBy(text).length > 0;
}

/** True when a user message holds pasted text, by the record stored with it
 *  or by this session's paste record. */
export function userMessageHoldsPaste(
  text: string,
  provenance?: MessageProvenance,
): boolean {
  return provenance?.pasted === true || holdsPastedText(text);
}

/**
 * What a message about to be sent holds that the user did not type, to be
 * stored with it. `base` is the record of the message it re-sends or edits.
 */
export function captureProvenance(
  text: string,
  base?: MessageProvenance,
): MessageProvenance {
  const held = pastesHeldBy(text);
  const pasted = base?.pasted === true || held.length > 0;
  let allOutside = base?.allOutside === true || held.some((p) => p.overflow);
  const outside = new Set(base?.outsideHosts ?? []);
  for (const h of hostsIn(splitUserText(text).typed)) {
    if (isPastedHost(h)) outside.add(h);
  }
  if (outside.size > MAX_RECORDED_HOSTS) allOutside = true;
  return {
    ...(pasted ? { pasted: true } : {}),
    ...(allOutside
      ? { allOutside: true }
      : outside.size > 0
        ? { outsideHosts: [...outside] }
        : {}),
  };
}

const installed = new WeakSet<Document>();

/** Kept for chat boxes that mark themselves; every text box is recorded. */
export const CHAT_PASTE_ATTR = "data-chat-composer";

/** Props for a chat message box. */
export const chatComposerProps = { [CHAT_PASTE_ATTR]: "" } as const;

/** Password boxes are never recorded. */
function isSecretField(target: EventTarget | null): boolean {
  const el = target as Element | null;
  return (
    !!el &&
    typeof el.closest === "function" &&
    !!el.closest('input[type="password" i]')
  );
}

/** Listen for text pasted or dropped anywhere in the window. Safe to call
 *  more than once. */
export function installPasteRecorder(
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): void {
  if (!doc || installed.has(doc)) return;
  installed.add(doc);
  doc.addEventListener(
    "paste",
    (e) => {
      if (isSecretField(e.target)) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text) recordPaste(text);
    },
    true,
  );
  doc.addEventListener(
    "drop",
    (e) => {
      if (isSecretField(e.target)) return;
      const dt = e.dataTransfer;
      if (!dt || (dt.files && dt.files.length > 0)) return;
      const text = dt.getData("text/plain");
      if (text) recordPaste(text);
    },
    true,
  );
}

/** Forget every recorded paste. For tests. */
export function clearPastes(): void {
  pastes.length = 0;
}
