/* Text pasted or dropped into a text box during the app session, and the text
 * of files dropped or picked in the chat box. A host that appears in it does
 * not count as named by the user, and a message that holds pasted text counts
 * as outside content. Pasting a single link or host on its own into a chat
 * box is the same as typing it, for a message that holds that link. When a
 * message is sent, what it held is recorded with the message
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
const MAX_PICKS = 256;
/** Pasted text kept to tell a lone link typed apart from the same link inside
 *  a paste; a paste longer than this never lets such a link name its host. */
const MAX_KEPT_TEXT = 256 * 1024;
const MAX_KEPT_TEXT_TOTAL = 8 * 1024 * 1024;

interface Paste {
  /** A few lines of the paste, to recognise it inside a message. */
  marks: string[];
  hosts: Set<string>;
  /** The paste held more hosts than a message record lists. */
  overflow: boolean;
  /** The paste itself, line breaks as LF; null when too long to keep. */
  text: string | null;
}

/** Recent pastes and attachments, oldest first. */
const pastes: Paste[] = [];
/** Links or hosts pasted on their own into a chat box: host -> pasted text. */
const picks = new Map<string, string>();

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;
const LINE_BREAKS = /(?:\r\n|[\r\n\u2028\u2029])+/g;

/** Every kind of line break as LF, the way a text area reports it. */
function normalizeBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The forms a paste can take once in a box: a one-line box drops line
 *  breaks, and they may also end up as spaces. */
function lineForms(text: string): string[] {
  if (!LINE_BREAK.test(text)) return [text];
  return [text, text.replace(LINE_BREAKS, ""), text.replace(LINE_BREAKS, " ")];
}

function marksOf(text: string): string[] {
  const lines = text
    .split(LINE_BREAK)
    .map((l) => l.trim())
    .filter((l) => l.length >= MARK_MIN);
  if (lines.length === 0) {
    return text.length >= SHORT_PASTE_MIN
      ? lineForms(text).map((t) => t.slice(0, MARK_MAX))
      : [];
  }
  const step = Math.max(1, Math.floor(lines.length / MARKS_PER_PASTE));
  const out: string[] = [];
  for (let i = 0; i < lines.length && out.length < MARKS_PER_PASTE; i += step) {
    out.push(lines[i].slice(0, MARK_MAX));
  }
  return out;
}

/** A link: its host part, then a path, query or fragment in visible ASCII. */
const LONE_URL =
  /^https?:\/\/(?<host>[^\s/?#<>"'`)\]]+)(?:[/?#][\x21-\x7e]*)?$/i;
const LONE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}\.?(?:[/?#][\x21-\x7e]*)?$/i;
/** A host part: dot-separated labels of letters (any script), digits and
 *  hyphens, then an optional port. No sign-in part, nothing invisible. */
const HOST_PART =
  /^(?:(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{M}.-])+(?::\d{1,5})?$/u;
const MAX_LABEL = 63;
const MAX_HOSTNAME = 253;

/** True when `hostname` (as `URL` gives it) fits in DNS. */
function fitsDns(hostname: string): boolean {
  const h = hostname.replace(/\.$/, "");
  return (
    h.length > 0 &&
    h.length <= MAX_HOSTNAME &&
    h.split(".").every((l) => l.length > 0 && l.length <= MAX_LABEL)
  );
}

/** True when the whole text is one link or host name and nothing else. */
function isLoneDestination(text: string): boolean {
  if (text.length > LONE_LINK_MAX) return false;
  const url = LONE_URL.exec(text);
  if (url) {
    if (!HOST_PART.test(url.groups?.host ?? "")) return false;
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return false;
    }
    if (parsed.username || parsed.password || !fitsDns(parsed.hostname)) {
      return false;
    }
  } else if (!LONE_HOST.test(text)) {
    return false;
  }
  return hostsIn(text).length === 1;
}

function remember(entry: Paste): void {
  if (entry.marks.length === 0 && entry.hosts.size === 0) return;
  // A host pasted again inside other text is outside text again.
  for (const h of entry.hosts) picks.delete(h);
  pastes.push(entry);
  let total = pastes.reduce((n, p) => n + p.hosts.size, 0);
  while (
    pastes.length > 1 &&
    (pastes.length > MAX_PASTES || total > MAX_HOSTS_TOTAL)
  ) {
    total -= pastes.shift()!.hosts.size;
  }
  // Older pastes give up their kept text first; their links then stay outside.
  let kept = pastes.reduce((n, p) => n + (p.text?.length ?? 0), 0);
  for (const p of pastes) {
    if (kept <= MAX_KEPT_TEXT_TOTAL) break;
    kept -= p.text?.length ?? 0;
    p.text = null;
  }
}

/** Every host in one paste is kept, however many there are; the newest paste
 *  is never dropped to make room. */
function hostsOf(text: string): { hosts: Set<string>; overflow: boolean } {
  const hosts = new Set<string>();
  for (const form of lineForms(text)) {
    for (const h of hostsIn(form)) hosts.add(h);
  }
  return { hosts, overflow: hosts.size > HOSTS_PER_PASTE };
}

/**
 * Record text pasted or dropped into a text box. `inChatBox` = it landed in
 * a box whose text is sent to the model; only there does a link pasted on its
 * own name its site, and elsewhere such a paste is not recorded at all.
 */
export function recordPaste(
  raw: string,
  { inChatBox = true }: { inChatBox?: boolean } = {},
): void {
  const text = normalizeBreaks(String(raw ?? "")).trim();
  if (!text) return;
  if (isLoneDestination(text)) {
    if (!inChatBox) return;
    // One link or host on its own: the user picked that destination.
    const host = canonicalHost(hostsIn(text)[0]);
    picks.delete(host);
    picks.set(host, text);
    while (picks.size > MAX_PICKS) picks.delete(picks.keys().next().value!);
    return;
  }
  remember({
    marks: marksOf(text),
    ...hostsOf(text),
    text: text.length <= MAX_KEPT_TEXT ? text : null,
  });
}

/** Record the text of a file dropped or picked in the chat box. Its hosts
 *  are not named by the user; the file block itself marks the message. */
export function recordAttachment(raw: string): void {
  const text = String(raw ?? "");
  if (!text.trim()) return;
  remember({ marks: [], ...hostsOf(text), text: null });
}

const BEFORE_TOKEN = /[\s(<"'[]/;
const AFTER_TOKEN = /[\s)>"'\].,;:!?]/;

/** How many times `text` holds `piece` as a word of its own. */
function wordCount(text: string, piece: string): number {
  let n = 0;
  for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + 1)) {
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + piece.length] ?? "";
    if ((!before || BEFORE_TOKEN.test(before)) && (!after || AFTER_TOKEN.test(after))) {
      n++;
    }
  }
  return n;
}

/**
 * True when `host` (canonical form) appeared inside pasted or attached text.
 * With `text`, the message being judged: false when that message holds a link
 * to `host` the user pasted on its own into a chat box, more times than the
 * pastes in the message hold it.
 */
export function isPastedHost(host: string, text?: string): boolean {
  if (!pastes.some((p) => p.hosts.has(host))) return false;
  const pick = picks.get(host);
  if (text == null || pick == null) return true;
  const body = normalizeBreaks(text);
  let inPastes = 0;
  for (const p of pastesHeldBy(body)) {
    if (!p.hosts.has(host)) continue;
    // A paste too long to keep may hold the link any number of times.
    if (p.text == null) return true;
    inPastes += Math.max(...lineForms(p.text).map((f) => wordCount(f, pick)));
  }
  return wordCount(body, pick) <= inPastes;
}

function pastesHeldBy(text: string): Paste[] {
  if (!text) return [];
  const body = normalizeBreaks(text);
  return pastes.filter((p) => p.marks.some((m) => body.includes(m)));
}

/** True when `text` contains part of something pasted this session. */
export function holdsPastedText(text: string): boolean {
  return pastesHeldBy(text).length > 0;
}

/** True when a user message holds text the user did not type here: pasted
 *  or imported, by the record stored with it, or pasted by this session's
 *  paste record. */
export function userMessageHoldsPaste(
  text: string,
  provenance?: MessageProvenance,
): boolean {
  return (
    provenance?.pasted === true ||
    provenance?.imported === true ||
    holdsPastedText(text)
  );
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
  // An edit or resend of an imported message still holds imported text.
  const imported = base?.imported === true;
  let allOutside = base?.allOutside === true || held.some((p) => p.overflow);
  const outside = new Set(base?.outsideHosts ?? []);
  const typed = splitUserText(text).typed;
  for (const h of hostsIn(typed)) {
    if (isPastedHost(h, typed)) outside.add(h);
  }
  if (outside.size > MAX_RECORDED_HOSTS) allOutside = true;
  return {
    ...(pasted ? { pasted: true } : {}),
    ...(imported ? { imported: true } : {}),
    ...(allOutside
      ? { allOutside: true }
      : outside.size > 0
        ? { outsideHosts: [...outside] }
        : {}),
  };
}

const installed = new WeakSet<Document>();

/** Marks a box whose text is sent to the model. Every text box is recorded;
 *  only in these does a link pasted on its own name its site. */
export const CHAT_PASTE_ATTR = "data-chat-composer";

/** Props for a chat message box. */
export const chatComposerProps = { [CHAT_PASTE_ATTR]: "" } as const;

function inChatBox(target: EventTarget | null): boolean {
  const el = target as Element | null;
  return (
    !!el &&
    typeof el.closest === "function" &&
    !!el.closest(`[${CHAT_PASTE_ATTR}]`)
  );
}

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
      if (text) recordPaste(text, { inChatBox: inChatBox(e.target) });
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
      if (text) recordPaste(text, { inChatBox: inChatBox(e.target) });
    },
    true,
  );
}

/** Forget every recorded paste. For tests. */
export function clearPastes(): void {
  pastes.length = 0;
  picks.clear();
}
