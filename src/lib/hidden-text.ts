/* ── Characters a reader cannot see ──────────────────────────────────────────
 *
 * The one rule for text that reaches a model after someone reviewed it on
 * screen: imported Flow cards, imported conversations and held system
 * prompts, memories and skills. What is removed here is exactly what review
 * screens mark (`revealHiddenChars`), so the model reads what the reviewer
 * saw. The invisible parts of an emoji (joiners, presentation selectors, the
 * tags of the three recommended subdivision flags) belong to the picture and
 * stay, and so do the marks some scripts need to be spelled right: a joiner
 * inside an Arabic or Indic word, a direction mark at the edge of
 * right-to-left text. A variation selector after an ideograph only picks a
 * glyph, so it goes. Import-free, so the data layer, the stores and the views
 * share it.
 */

/** Characters that draw nothing or reorder text: zero-width, bidi controls,
 *  invisible fillers, variation selectors and Unicode tag characters. */
export const INVISIBLE_CLASS =
  "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F" +
  "\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFE00-\\uFE0F" +
  "\\uFEFF\\uFFA0\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}";

/** Control characters other than tab and newline, plus the Unicode line and
 *  paragraph separators. */
export const CONTROL_CLASS =
  "\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029";

const tagged = (code: string) =>
  [...code].map((c) => `\\u{${(0xe0000 + c.charCodeAt(0)).toString(16)}}`).join("");

/** An emoji whose sequence includes characters that are invisible alone: one
 *  presentation selector or skin tone per picture, joiners between pictures,
 *  keycaps, and the England, Scotland and Wales flags. */
const EMOJI_ELEMENT =
  "\\p{Extended_Pictographic}(?:[\\u{1F3FB}-\\u{1F3FF}]|[\\uFE0E\\uFE0F])?";
const EMOJI_SEQUENCE =
  `\\u{1F3F4}(?:${["gbeng", "gbsct", "gbwls"].map(tagged).join("|")})\\u{E007F}` +
  `|[#*0-9]\\uFE0F?\\u20E3` +
  `|${EMOJI_ELEMENT}(?:\\u200D${EMOJI_ELEMENT})*`;

/** Any character of `scripts`. */
const ofScripts = (scripts: readonly string[]) =>
  `[${scripts.map((sc) => `\\p{scx=${sc}}`).join("")}]`;
/** One character of `scripts` that is a letter or a combining mark. */
const letterOf = (scripts: readonly string[]) => `(?=${ofScripts(scripts)})[\\p{L}\\p{M}]`;
/** One of `marks` directly after `prev`; the mark is matched first. */
const after = (prev: string, marks: string) => `[${marks}](?<=${prev}[${marks}])`;

/** Scripts whose spelling uses the zero-width joiner and non-joiner. */
const JOINING = [
  "Arab", "Syrc", "Nkoo", "Mand", "Mong", "Adlm", "Rohg",
  "Deva", "Beng", "Guru", "Gujr", "Orya", "Taml", "Telu", "Knda", "Mlym",
  "Sinh", "Mymr", "Khmr", "Tibt",
];
/** The viramas of those scripts, after which a joiner may end a word in a
 *  half form. */
const VIRAMAS =
  "\\u094D\\u09CD\\u0A4D\\u0ACD\\u0B4D\\u0BCD\\u0C4D\\u0CCD\\u0D3B\\u0D3C\\u0D4D" +
  "\\u0DCA\\u0F84\\u1039\\u103A\\u17D2";
/** Right-to-left scripts, at the edges of whose text direction marks are
 *  kept. */
const RTL = ["Hebr", "Arab", "Syrc", "Thaa", "Nkoo", "Samr", "Mand", "Adlm", "Rohg"];

const JOINERS = "\\u200C\\u200D";
const DIRECTION_MARKS = "\\u200E\\u200F\\u061C";
const RTL_LETTER = letterOf(RTL);
/** Not a right-to-left letter and not a direction mark (or the text's end). */
const NOT_RTL_OR_MARK = `(?!${RTL_LETTER}|[${DIRECTION_MARKS}])`;

/** Single marks that are part of how a script is written: ZWNJ or ZWJ between
 *  letters or marks of a joining script, or after a virama (a half form at a
 *  word's end); one Mongolian selector or vowel separator after a Mongolian
 *  letter; one LRM, RLM or ALM where right-to-left text meets other text,
 *  never between two right-to-left letters or beside another such mark. */
const SCRIPT_MARK = [
  `${after(letterOf(JOINING), JOINERS)}(?=${letterOf(JOINING)})`,
  after(`[${VIRAMAS}]`, JOINERS),
  after(letterOf(["Mong"]), "\\u180B-\\u180F"),
  `${after(RTL_LETTER, DIRECTION_MARKS)}${NOT_RTL_OR_MARK}`,
  `[${DIRECTION_MARKS}](?<!(?:${RTL_LETTER}|[${DIRECTION_MARKS}])[${DIRECTION_MARKS}])(?=${RTL_LETTER})`,
].join("|");

/** What stays: whole emoji and script marks (group 1); the rest of the
 *  pattern matches what goes. */
const KEPT = `(${EMOJI_SEQUENCE}|${SCRIPT_MARK})`;
const INVISIBLE_G = new RegExp(`${KEPT}|[${INVISIBLE_CLASS}]`, "gu");
const HIDDEN_G = new RegExp(`${KEPT}|[${INVISIBLE_CLASS}${CONTROL_CLASS}]`, "gu");
const TAG_CHAR = /^[\u{E0000}-\u{E007F}]$/u;
/** Removed characters that change the order text is drawn in: the embedding,
 *  override and isolate controls, and direction marks other than script marks. */
const DIRECTION_CHAR = /^[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]$/u;

/** `text` without invisible characters; emoji, controls and line breaks stay. */
export function stripInvisibleChars(text: string): string {
  return text.replace(INVISIBLE_G, (_m, emoji?: string) => emoji ?? "");
}

/** Remove invisible, bidi and control characters; line breaks, tabs and
 *  emoji stay. A CRLF line break becomes LF. */
export function stripHiddenChars(text: string): string {
  return text.replace(HIDDEN_G, (_m, emoji?: string) => emoji ?? "");
}

/** True when {@link stripHiddenChars} would remove anything, a carriage
 *  return included. */
export function hasHiddenChars(text: string): boolean {
  for (const m of text.matchAll(HIDDEN_G)) if (m[1] == null) return true;
  return false;
}

/** True when `text` holds a character {@link stripHiddenChars} removes that
 *  changes the order text is drawn in. */
export function hasDirectionChars(text: string): boolean {
  for (const m of text.matchAll(HIDDEN_G)) {
    if (m[1] == null && DIRECTION_CHAR.test(m[0])) return true;
  }
  return false;
}

/** `text` without the characters {@link hasDirectionChars} looks for; every
 *  other character stays. */
export function stripDirectionChars(text: string): string {
  return text.replace(HIDDEN_G, (m, kept?: string) =>
    kept ?? (DIRECTION_CHAR.test(m) ? "" : m),
  );
}

/** How many characters {@link stripHiddenChars} removes, not counting the
 *  carriage return of a CRLF line break. */
export function countHiddenChars(text: string): number {
  const lf = text.replace(/\r\n/g, "\n");
  return [...lf].length - [...stripHiddenChars(lf)].length;
}

/** A run of text: visible as it is, or hidden characters written out. */
export type HiddenPart =
  | { text: string; hidden: false }
  | { text: string; hidden: true };

const NAMED: Record<number, string> = {
  0x0d: "CR",
  0x061c: "ALM",
  0x1b: "ESC",
  0xad: "SHY",
  0x200b: "ZWSP",
  0x200c: "ZWNJ",
  0x200d: "ZWJ",
  0x200e: "LRM",
  0x200f: "RLM",
  0x202a: "LRE",
  0x202b: "RLE",
  0x202c: "PDF",
  0x202d: "LRO",
  0x202e: "RLO",
  0x2028: "LSEP",
  0x2029: "PSEP",
  0x2060: "WJ",
  0x2066: "LRI",
  0x2067: "RLI",
  0x2068: "FSI",
  0x2069: "PDI",
  0xfe0e: "VS15",
  0xfe0f: "VS16",
  0xfeff: "BOM",
};

function codeLabel(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  return NAMED[cp] ?? `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Tag characters spell ASCII; show what they spell. */
function tagLabel(run: string[]): string {
  const spelled = run
    .map((ch) => {
      const v = (ch.codePointAt(0) ?? 0) - 0xe0000;
      return v >= 0x20 && v <= 0x7e ? String.fromCharCode(v) : "";
    })
    .join("");
  return `⟦${run.length} hidden tag character${run.length === 1 ? "" : "s"}${
    spelled ? `: "${spelled}"` : ""
  }⟧`;
}

/** Which removed characters {@link revealHiddenChars} labels: all of them,
 *  or only those that change the order text is drawn in. */
export type RevealScope = "all" | "direction";

/**
 * Split `text` so that every character {@link stripHiddenChars} would remove
 * stands out as a visible label; a run of tag characters is one label that
 * shows the text it spells. CRLF line breaks, newlines, tabs and emoji stay
 * as they are. With `scope` "direction" only the characters
 * {@link hasDirectionChars} looks for are labelled; the rest stay as text.
 */
export function revealHiddenChars(text: string, scope: RevealScope = "all"): HiddenPart[] {
  const parts: HiddenPart[] = [];
  let plain = "";
  let tags: string[] = [];
  const flushPlain = () => {
    if (plain) parts.push({ text: plain, hidden: false });
    plain = "";
  };
  const flushTags = () => {
    if (tags.length) parts.push({ text: tagLabel(tags), hidden: true });
    tags = [];
  };
  let last = 0;
  for (const m of text.matchAll(HIDDEN_G)) {
    const at = m.index ?? 0;
    const before = text.slice(last, at);
    if (before) {
      flushTags();
      plain += before;
    }
    last = at + m[0].length;
    if (
      m[1] != null ||
      (m[0] === "\r" && text[last] === "\n") ||
      (scope === "direction" && !DIRECTION_CHAR.test(m[0]))
    ) {
      flushTags();
      plain += m[0];
      continue;
    }
    flushPlain();
    if (TAG_CHAR.test(m[0])) {
      tags.push(m[0]);
    } else {
      flushTags();
      parts.push({ text: `⟦${codeLabel(m[0])}⟧`, hidden: true });
    }
  }
  const rest = text.slice(last);
  if (rest) {
    flushTags();
    plain += rest;
  }
  flushTags();
  flushPlain();
  return parts;
}

/** `text` as one string, with each character {@link revealHiddenChars}
 *  labels written as its label: for places that take text only, such as a
 *  tooltip. */
export function revealedLabels(text: string, scope: RevealScope = "all"): string {
  return revealHiddenChars(text, scope)
    .map((p) => p.text)
    .join("");
}
