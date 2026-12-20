/* Text pasted into a chat box during the app session, kept in memory only.
 * A host that appears inside pasted text does not count as named by the user,
 * and a message that holds pasted text counts as outside content. Pasting a
 * single link or host on its own is the same as typing it. Saved settings such
 * as Flow card prompts are not chat messages and are not recorded. */

import { hostsIn } from "./hosts";

const MAX_PASTES = 64;
const MAX_HOSTS = 4096;
const MARKS_PER_PASTE = 8;
/** Lines shorter than this are too common to tell a paste apart. */
const MARK_MIN = 16;
const MARK_MAX = 200;
const SHORT_PASTE_MIN = 8;

/** Hosts seen inside pasted text, oldest first. */
const pastedHosts = new Map<string, true>();
/** A few lines of each recent paste, to recognise it inside a message. */
const pasteMarks: string[][] = [];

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

export function recordPaste(raw: string): void {
  const text = String(raw ?? "").trim();
  if (!text) return;
  if (!/\s/.test(text)) {
    // One link or host on its own: the user picked that destination.
    for (const h of hostsIn(text)) pastedHosts.delete(h);
    return;
  }
  for (const h of hostsIn(text)) {
    pastedHosts.delete(h);
    pastedHosts.set(h, true);
  }
  while (pastedHosts.size > MAX_HOSTS) {
    const oldest = pastedHosts.keys().next().value;
    if (oldest === undefined) break;
    pastedHosts.delete(oldest);
  }
  const marks = marksOf(text);
  if (marks.length > 0) {
    pasteMarks.push(marks);
    if (pasteMarks.length > MAX_PASTES) pasteMarks.shift();
  }
}

/** True when `host` (canonical form) appeared inside pasted text. */
export function isPastedHost(host: string): boolean {
  return pastedHosts.has(host);
}

/** True when `text` contains part of something pasted this session. */
export function holdsPastedText(text: string): boolean {
  if (!text) return false;
  return pasteMarks.some((marks) => marks.some((m) => text.includes(m)));
}

const installed = new WeakSet<Document>();

/** Attribute that marks a box whose text is sent to the model as a chat message. */
export const CHAT_PASTE_ATTR = "data-chat-composer";

/** Props for a chat message box, so pastes into it are recorded. */
export const chatComposerProps = { [CHAT_PASTE_ATTR]: "" } as const;

/** True when a paste landed in a chat message box. */
export function isChatComposerTarget(target: EventTarget | null): boolean {
  const el = target as Element | null;
  return !!el && typeof el.closest === "function" && !!el.closest(`[${CHAT_PASTE_ATTR}]`);
}

/** Listen for pastes into chat message boxes. Safe to call more than once. */
export function installPasteRecorder(
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): void {
  if (!doc || installed.has(doc)) return;
  installed.add(doc);
  doc.addEventListener(
    "paste",
    (e) => {
      if (!isChatComposerTarget(e.target)) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text) recordPaste(text);
    },
    true,
  );
}

/** Forget every recorded paste. For tests. */
export function clearPastes(): void {
  pastedHosts.clear();
  pasteMarks.length = 0;
}
