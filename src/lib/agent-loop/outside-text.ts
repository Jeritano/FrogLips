/* Parts of a user message the user did not type: files dropped or picked in
 * the chat box, and data the app fenced in. Each block carries a random id and
 * ends only at the closer with the same id, so text inside a block cannot end
 * it early. A message whose markers do not pair up is not split at all: none
 * of it counts as typed. Kept free of runtime imports so the chat box and the
 * database layer can use it. */

import type { MessageProvenance } from "../../types";

const ID_HEX = 16;
const SKIPPED_NOTE = "(skipped, would exceed 1 MB combined limit)";

/** A fresh, unguessable block id. */
function newBlockId(): string {
  const bytes = new Uint8Array(ID_HEX / 2);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A file name on one plain line: no control, separator or invisible
 *  characters, no brackets that could pass for a block id. */
function cleanName(name: string): string {
  const flat = String(name ?? "")
    .replace(
      /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g,
      "?",
    )
    .replace(/[[\]]/g, "?")
    .trim();
  return (flat || "file").slice(0, 200);
}

/** A dropped or picked text file, as inserted into the chat box. */
export function fenceAttachment(
  name: string,
  content: string,
  id: string = newBlockId(),
): string {
  return `\n\n--- file: ${cleanName(name)} [${id}] ---\n${content}\n--- end file [${id}] ---\n`;
}

/** The note left in the chat box for a file that was not inserted. */
export function skippedAttachment(name: string): string {
  return `\n\n--- file: ${cleanName(name)} ${SKIPPED_NOTE} ---\n`;
}

/** One inserted file, header and closer with the same id, body between. */
const FILE_BLOCK = new RegExp(
  `^(--- file: [^\\n]*? \\[([0-9a-f]{${ID_HEX}})\\] ---)\\n([\\s\\S]*?)\\n(--- end file \\[\\2\\] ---)$`,
  "gmu",
);

/**
 * `text` with the body of every inserted file replaced by `fence(body, i)`,
 * `i` counting the files from 0. Headers, closers and the text around the
 * files stay as they are.
 */
export function mapAttachmentBodies(
  text: string,
  fence: (body: string, index: number) => string,
): string {
  let i = 0;
  return String(text ?? "").replace(
    FILE_BLOCK,
    (_m, header: string, _id: string, body: string, closer: string) =>
      `${header}\n${fence(body, i++)}\n${closer}`,
  );
}

export interface UserTextParts {
  /** What the user typed. When the markers do not pair up, only the text
   *  before the first marker that fails to pair. */
  typed: string;
  /** True when anything was left out of `typed`. */
  outside: boolean;
  /** False when a block has no matching closer or a closer has no block. */
  intact: boolean;
}

const ESC = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every marker that opens or closes a block, in one pass. */
const MARKER = new RegExp(
  [
    // A file the chat box inserted, with its id.
    `^--- file: [^\\n]*? \\[(?<fileId>[0-9a-f]{${ID_HEX}})\\] ---$`,
    // A file that was not inserted: one line, no body.
    `^--- file: [^\\n]* ${ESC(SKIPPED_NOTE)} ---$`,
    // Anything else in the form of the app's file header or closer, past or
    // present (a diff's "--- file.txt" line is not one).
    `^--- file:[^\\n]*$`,
    `^--- end file(?:\\s*\\[[^\\n]*|\\s*---\\s*|\\s*)$`,
    // App-fenced data, with or without an id.
    `<\\s*untrusted-data\\b(?<fenceAttrs>[^>\\n]*)>?`,
    `<\\s*\\/\\s*untrusted-data\\b[^>\\n]*>?`,
  ].join("|"),
  "gimu",
);

/** Split a user message into what the user typed and everything else. */
export function splitUserText(text: string): UserTextParts {
  const src = String(text ?? "");
  const typed: string[] = [];
  let outside = false;
  let pos = 0;
  MARKER.lastIndex = 0;
  for (let m = MARKER.exec(src); m; m = MARKER.exec(src)) {
    typed.push(src.slice(pos, m.index));
    outside = true;
    const after = m.index + m[0].length;
    const fileId = m.groups?.fileId;
    const fenceId = /^<\s*untrusted-data\b/i.test(m[0])
      ? /\bid\s*=\s*"([0-9a-f]{8,64})"/i.exec(m.groups?.fenceAttrs ?? "")?.[1]
      : undefined;
    let end = -1;
    if (fileId) {
      const close = new RegExp(`^--- end file \\[${fileId}\\] ---$`, "m");
      const rest = src.slice(after);
      const c = close.exec(rest);
      if (c) end = after + c.index + c[0].length;
    } else if (fenceId) {
      const close = new RegExp(
        `<\\s*\\/\\s*untrusted-data\\s+id\\s*=\\s*"${fenceId}"\\s*>`,
        "i",
      );
      const rest = src.slice(after);
      const c = close.exec(rest);
      if (c) end = after + c.index + c[0].length;
    } else if (m[0].startsWith("--- file: ") && m[0].endsWith(`${SKIPPED_NOTE} ---`)) {
      end = after;
    }
    if (end < 0) {
      // An unpaired, unknown or id-less marker: nothing from here on counts
      // as typed, and the message as a whole cannot be trusted to name sites.
      return { typed: typed.join(" "), outside: true, intact: false };
    }
    pos = end;
    MARKER.lastIndex = end;
  }
  typed.push(src.slice(pos));
  return { typed: typed.join(" "), outside, intact: true };
}

/** True when a user message holds files or fenced data. */
export function holdsOutsideBlocks(text: string): boolean {
  return splitUserText(text).outside;
}

/** True when a message of any role holds files, fenced data or the native
 *  scanner's data markers: content that did not come from the user. */
export function holdsUntrustedMarker(text: string): boolean {
  return holdsOutsideBlocks(text) || /\bUNTRUSTED CONTENT\b/i.test(text);
}

/** Inserted-file headers and closers that carry an id. */
const FILE_HEADER_G = new RegExp(`^--- file: [^\\n]*? \\[([0-9a-f]{${ID_HEX}})\\] ---$`, "gmu");
const FILE_CLOSER_G = new RegExp(`^--- end file \\[([0-9a-f]{${ID_HEX}})\\] ---$`, "gmu");
/** Data-fence tags; an opening tag's id is read from its attributes. */
const DATA_OPEN_G = /<\s*untrusted-data\b([^>\n]*)(>?)/giu;
const DATA_CLOSER_G = /<\s*\/\s*untrusted-data\s+id\s*=\s*"([0-9a-f]{8,64})"\s*>/giu;
/** A marker line of the native scanner's data block, exactly as it writes it. */
const SCANNER_MARKER_1 = /^---(?:BEGIN|END) UNTRUSTED CONTENT---$/mu;

/** True when an opener comes before a closer with the same id; one pass over
 *  each kind of tag. */
function pairedIds(
  text: string,
  opener: RegExp,
  idOf: (m: RegExpMatchArray) => string | undefined,
  closer: RegExp,
): boolean {
  const lastCloser = new Map<string, number>();
  for (const m of text.matchAll(closer)) lastCloser.set(m[1].toLowerCase(), m.index ?? 0);
  if (lastCloser.size === 0) return false;
  for (const m of text.matchAll(opener)) {
    const id = idOf(m)?.toLowerCase();
    const at = id ? lastCloser.get(id) : undefined;
    if (at !== undefined && at > (m.index ?? 0)) return true;
  }
  return false;
}

/**
 * True when `text` holds a block only the app writes around outside content:
 * a data fence or an inserted file whose opener and closer carry the same id,
 * or a marker line of the native scanner. Text that only talks about such
 * blocks (a phrase, a header line without its closer) does not count.
 */
export function holdsAppFence(text: string): boolean {
  const s = String(text ?? "");
  return (
    pairedIds(s, FILE_HEADER_G, (m) => m[1], FILE_CLOSER_G) ||
    pairedIds(
      s,
      DATA_OPEN_G,
      (m) => (m[2] ? /\bid\s*=\s*"([0-9a-f]{8,64})"/i.exec(m[1])?.[1] : undefined),
      DATA_CLOSER_G,
    ) ||
    SCANNER_MARKER_1.test(s)
  );
}

/** Record for a stored message saved before records were kept: nothing in it
 *  can be shown to be typed, so it names no sites. */
export const UNKNOWN_PROVENANCE: MessageProvenance = Object.freeze({
  allOutside: true,
});

/** Record for a stored reply saved without a usable one (by an older version):
 *  its context cannot be shown to have held only what the user typed. */
export const UNKNOWN_REPLY_PROVENANCE: MessageProvenance = Object.freeze({
  outsideContext: true,
});

/** The record a stored row of `role` is judged by: the one saved with it, or
 *  the unknown record when it has none that can be read. A user row saved
 *  without one keeps none. */
export function storedProvenance(
  role: string,
  raw: unknown,
): MessageProvenance | undefined {
  const unknown = role === "assistant" ? UNKNOWN_REPLY_PROVENANCE : UNKNOWN_PROVENANCE;
  if (typeof raw === "string" && raw.length > 0) return parseProvenance(raw) ?? unknown;
  return role === "assistant" ? UNKNOWN_REPLY_PROVENANCE : undefined;
}

/** A stored record read back from the database, or null when it is unusable. */
export function parseProvenance(raw: unknown): MessageProvenance | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const hosts = Array.isArray(o.outsideHosts)
    ? o.outsideHosts.filter((h): h is string => typeof h === "string")
    : [];
  return {
    ...(o.pasted === true ? { pasted: true } : {}),
    ...(o.imported === true ? { imported: true } : {}),
    ...(o.allOutside === true ? { allOutside: true } : {}),
    ...(hosts.length > 0 ? { outsideHosts: hosts } : {}),
    ...(o.outsideContext === true ? { outsideContext: true } : {}),
  };
}

