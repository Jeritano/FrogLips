/* Answers to `ask_user` that look like a password, key or one-time code (the
 * same rule the question dialog uses before sending one). The checkpoint copy
 * of a run holds placeholders instead; the real text stays only in this
 * window's memory, so a resume in the same session gets it back and a resume
 * after a restart does not. */

import { answerLooksSensitive } from "./ask-user";
import { looksLikeSecret } from "../memory-client";

/** Most answers held in memory at once; the oldest is dropped first. */
const HELD_ANSWER_CAP = 64;
/** Most spellings one held answer keeps for putting text back. */
const HELD_FORMS_CAP = 512;
/** Shortest piece of an answer that is hidden wherever it appears. */
const MIN_SECRET_LEN = 4;
/** Shortest base64 run that stands for part of a held answer. */
const MIN_BASE64_LEN = 8;

interface HeldAnswer {
  callId: string;
  content: string;
  /** Spellings of the answer searched for in later turns. */
  match: string[];
  /** Placeholder index → the exact text it stands for. */
  forms: string[];
  formIndex: Map<string, number>;
}

/** Keyed by a random reference written into the masked copy. */
const heldAnswers = new Map<string, HeldAnswer>();
/** `callId + content` → reference, so re-checkpointing the same turn reuses it. */
const heldAnswerRefs = new Map<string, string>();

function holdAnswer(callId: string, content: string, pieces: string[]): string {
  const key = `${callId}\u0000${content}`;
  const known = heldAnswerRefs.get(key);
  if (known) return known;
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  const ref = `held-${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
  const match = spellingsOf(pieces);
  heldAnswerRefs.set(key, ref);
  heldAnswers.set(ref, {
    callId,
    content,
    match,
    forms: [...match],
    formIndex: new Map(match.map((f, i) => [f, i])),
  });
  while (heldAnswerRefs.size > HELD_ANSWER_CAP) {
    const [oldKey, oldRef] = heldAnswerRefs.entries().next().value as [string, string];
    heldAnswerRefs.delete(oldKey);
    heldAnswers.delete(oldRef);
  }
  return ref;
}

/** The typed answer of an `ask_user` result when it looks sensitive. */
function sensitiveAnswerOf(content: string): string | null {
  let answer: string;
  try {
    const r = JSON.parse(content) as { ok?: unknown; answer?: unknown } | null;
    if (r && r.ok === true && typeof r.answer === "string") answer = r.answer;
    else return null; // declined / stopped / limit: no typed text
  } catch {
    // Not the usual shape: judge the whole body.
    answer = content;
  }
  return answerLooksSensitive(answer) ? answer : null;
}

/** One unbroken run of letters and digits long enough to be a key. */
const LONG_TOKEN_RE = /^[A-Za-z0-9_\-+/=]{20,}$/;

/**
 * The pieces of a sensitive answer a later call may repeat: the whole answer,
 * the value after "password is" / "token:", and any word that looks like a
 * credential. Ordinary words, host names and numbers inside a longer answer
 * are not held.
 */
function secretPieces(answer: string): string[] {
  const out = new Set<string>();
  const add = (t: string) => {
    const v = t.trim().replace(/^["'`]+|["'`.,;]+$/g, "");
    if (v.length >= MIN_SECRET_LEN) out.add(v);
  };
  add(answer);
  const after = /\b(?:password|passcode|passphrase|api[\s_-]?key|secret|token)\b\s*(?:is|=|:)\s*(.+)$/i.exec(
    answer,
  );
  if (after) {
    const tail = after[1].trim();
    add(tail);
    const quoted = /^(["'`])(.+?)\1/.exec(tail);
    add(quoted ? quoted[2] : tail.split(/\s+/)[0]);
  }
  for (const w of answer.split(/\s+/)) {
    const v = w.replace(/^["'`(]+|["'`).,;]+$/g, "");
    if (looksLikeSecret(v) || (LONG_TOKEN_RE.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v))) {
      add(v);
    }
  }
  return [...out];
}

function jsonEscaped(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/**
 * The base64 text that stands for `piece` wherever it sits in the encoded
 * bytes ("user:" + piece included): for each of the three byte offsets, the
 * groups made only of the piece's own bytes. Standard and URL alphabets.
 */
function base64Middles(piece: string): string[] {
  const bytes = new TextEncoder().encode(piece);
  const out: string[] = [];
  for (let off = 0; off < 3; off++) {
    const buf = new Uint8Array(off + bytes.length);
    buf.set(bytes, off);
    const first = off === 0 ? 0 : 1;
    const last = Math.floor(buf.length / 3);
    if (last <= first) continue;
    let bin = "";
    for (const x of buf.subarray(first * 3, last * 3)) bin += String.fromCharCode(x);
    const b64 = btoa(bin);
    if (b64.length < MIN_BASE64_LEN) continue;
    out.push(b64, b64.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

/**
 * Every spelling a later turn may carry a piece in: as typed, JSON-escaped
 * once and twice, URL-encoded, shell-quoted, and base64. Longest first, so a
 * whole answer is replaced before a word inside it.
 */
function spellingsOf(pieces: string[]): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= MIN_SECRET_LEN) out.add(s);
  };
  for (const p of pieces) {
    add(p);
    const j = jsonEscaped(p);
    add(j);
    add(jsonEscaped(j));
    try {
      const u = encodeURIComponent(p);
      add(u);
      add(u.replace(/%20/g, "+"));
      add(u.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()));
    } catch {
      // Unpaired surrogate: no URL spelling.
    }
    add(p.replace(/'/g, "'\\''"));
    add(p.replace(/'/g, `'"'"'`));
    add(p.replace(/["\\$`]/g, "\\$&"));
    for (const b of base64Middles(p)) add(b);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Placeholder for held text in any other checkpointed text; the `num` form
 *  stands in for a JSON number and is written as a JSON string. */
const PLACEHOLDER_RE = /"<withheld-num:(held-[0-9a-f]{24}):(\d+)>"|<withheld(?:-num)?:(held-[0-9a-f]{24}):(\d+)>/g;
const NUM_PLACEHOLDER_RE = /^<withheld-num:(held-[0-9a-f]{24}):(\d+)>$/;

/** Index of `text` among the forms of `ref`, added when new; -1 when full. */
function formIndexOf(ref: string, text: string): number {
  const held = heldAnswers.get(ref);
  if (!held) return -1;
  const known = held.formIndex.get(text);
  if (known !== undefined) return known;
  if (held.forms.length >= HELD_FORMS_CAP) return -1;
  held.forms.push(text);
  held.formIndex.set(text, held.forms.length - 1);
  return held.forms.length - 1;
}

function placeholder(ref: string, text: string, kind = "withheld"): string {
  const i = formIndexOf(ref, text);
  return i < 0 ? "<withheld>" : `<${kind}:${ref}:${i}>`;
}

/** Header names whose whole value is a credential. */
const CREDENTIAL_KEY_RE =
  /^(?:proxy-)?authorization$|^(?:set-)?cookie$|(?:^|[-_])(?:api[-_]?key|access[-_]?token|auth[-_]?token)$/i;
/** The same headers as a key and string value inside JSON text. */
const JSON_CREDENTIAL_RE =
  /"((?:proxy-)?authorization|(?:set-)?cookie|(?:[A-Za-z0-9_-]*[-_])?(?:api[-_]?key|access[-_]?token|auth[-_]?token))"(\s*:\s*)"((?:[^"\\]|\\.)+)"/gi;
/** The same headers written out in text, such as a shell command. */
const CREDENTIAL_HEADER_TEXT_RE =
  /\b((?:proxy-)?authorization\s*:\s*(?:(?:basic|bearer|digest|token|negotiate)\s+)?)([^\s"'\\<>]{4,})|\b((?:set-)?cookie\s*:\s*)([^\r\n"'\\<>]*=[^\r\n"'\\<>]*)/gi;
/** A placeholder already written; never rewritten. */
const PLACEHOLDER_SRC = "<withheld(?:-num)?:held-[0-9a-f]{24}:\\d+>|<withheld>";

/** Masks every held spelling of a run's sensitive answers. */
export interface HeldMasker {
  /** Mask a whole text: a tool result, an assistant turn, an argument string. */
  text(text: string): string;
  /** Mask every string, credential header and held number inside a value. */
  value<T>(v: T): T;
}

/** A masker for the answers held under `refs`; null when none is held. */
export function heldMasker(refs: readonly string[]): HeldMasker | null {
  const owner = new Map<string, string>();
  let headerRef: string | null = null;
  for (const ref of refs) {
    const held = heldAnswers.get(ref);
    if (!held) continue;
    headerRef ??= ref;
    for (const f of held.match) if (!owner.has(f)) owner.set(f, ref);
  }
  if (headerRef === null) return null;
  const hRef = headerRef;
  const alts = [...owner.keys()]
    .sort((a, b) => b.length - a.length)
    .map((k) => {
      const e = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // A number is held only where it stands alone, not inside a longer one.
      return /^\d+$/.test(k) ? `(?<!\\d)${e}(?!\\d)` : e;
    });
  const re = new RegExp([PLACEHOLDER_SRC, ...alts].join("|"), "g");

  // `escaped`: the text sits inside a JSON string that is serialized once more,
  // so the placeholder stands for the escaped spelling.
  const raw = (text: string, escaped: boolean): string => {
    const ph = (ref: string, s: string) => placeholder(ref, escaped ? jsonEscaped(s) : s);
    // Credential headers first, whole; then every held spelling elsewhere.
    let out = text.replace(
      JSON_CREDENTIAL_RE,
      (_w, k: string, sep: string, val: string) => `"${k}"${sep}"${ph(hRef, val)}"`,
    );
    out = out.replace(
      CREDENTIAL_HEADER_TEXT_RE,
      (_w, aHead?: string, aVal?: string, cHead?: string, cVal?: string) =>
        (aHead ?? cHead ?? "") + ph(hRef, aVal ?? cVal ?? ""),
    );
    return out.replace(re, (hit) =>
      hit.startsWith("<withheld") ? hit : ph(owner.get(hit) ?? hRef, hit),
    );
  };

  const walk = (v: unknown, escaped: boolean, key?: string): unknown => {
    if (typeof v === "string") {
      if (key !== undefined && CREDENTIAL_KEY_RE.test(key) && v.length > 0) {
        return placeholder(hRef, escaped ? jsonEscaped(v) : v);
      }
      return escaped ? raw(v, true) : text(v);
    }
    if (typeof v === "number") {
      const s = String(v);
      if (owner.has(s)) return placeholder(owner.get(s)!, s, "withheld-num");
      const m = raw(s, escaped);
      return m === s ? v : m;
    }
    if (Array.isArray(v)) return v.map((e) => walk(e, escaped));
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, e]) => [k, walk(e, escaped, k)]),
      );
    }
    return v;
  };

  // JSON text keeps its bytes when masking leaves it valid; otherwise (a held
  // number inside it) it is masked value by value and written out again.
  function text(t: string): string {
    const out = raw(t, false);
    if (out === t) return t;
    const lead = t.trimStart()[0];
    if (lead !== "{" && lead !== "[") return out;
    let parsed: unknown;
    try {
      parsed = JSON.parse(t);
    } catch {
      return out;
    }
    try {
      JSON.parse(out);
      return out;
    } catch {
      return JSON.stringify(walk(parsed, true));
    }
  }

  return {
    text,
    value: <T>(v: T) => walk(v, false) as T,
  };
}

/** Inverse of {@link HeldMasker.text} while this window still holds the text. */
export function restoreHeldText(text: string): string {
  if (!text.includes("<withheld")) return text;
  return text.replace(
    PLACEHOLDER_RE,
    (whole, nRef?: string, nI?: string, ref?: string, i?: string) => {
      const form = heldAnswers.get((nRef ?? ref)!)?.forms[Number(nI ?? i)];
      return form === undefined ? whole : form;
    },
  );
}

/** Inverse of {@link HeldMasker.value}. */
export function restoreHeldValue<T>(v: T): T {
  if (typeof v === "string") {
    const num = NUM_PLACEHOLDER_RE.exec(v);
    if (num) {
      const form = heldAnswers.get(num[1])?.forms[Number(num[2])];
      return (form === undefined ? v : Number(form)) as T;
    }
    return restoreHeldText(v) as T;
  }
  if (Array.isArray(v)) return v.map((e) => restoreHeldValue(e)) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, e]) => [k, restoreHeldValue(e)]),
    ) as T;
  }
  return v;
}

/** The memory reference of a sensitive answer, held on first sight. */
export function heldRefFor(callId: string, content: string): string | null {
  const answer = sensitiveAnswerOf(content);
  return answer === null ? null : holdAnswer(callId, content, secretPieces(answer));
}

/** The checkpoint copy of an `ask_user` result: unchanged unless the answer
 *  looks sensitive, else masked with a reference to the copy held in memory. */
export function maskSensitiveAnswer(callId: string, content: string): string {
  const ref = heldRefFor(callId, content);
  if (ref === null) return content;
  return JSON.stringify({
    ok: true,
    answer: "<withheld>",
    withheld: true,
    note:
      "The user answered, but the answer looked like a password, key or code, so it was not saved with this run. " +
      "Ask again only if you still need it.",
    held_ref: ref,
  });
}

/** Inverse of {@link maskSensitiveAnswer} for a resume in the same session:
 *  the held answer when this window still has it, else the masked copy. */
export function restoreHeldAnswer(callId: string, content: string): string {
  if (!content.startsWith("{")) return content;
  try {
    const r = JSON.parse(content) as { held_ref?: unknown } | null;
    if (!r || typeof r.held_ref !== "string") return content;
    const held = heldAnswers.get(r.held_ref);
    return held && held.callId === callId ? held.content : content;
  } catch {
    return content;
  }
}
