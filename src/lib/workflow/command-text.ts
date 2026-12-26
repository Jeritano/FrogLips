/* ── Command text the user can read in full ──────────────────────────────────
 *
 * A card's verify command is approved by reading it. These checks make sure
 * what is shown is everything that runs: one line, no characters that are
 * invisible, blank or that reorder the text on screen. Import-free so the
 * loader, the runner and the editor share it.
 */

/**
 * Controls, format characters (bidi overrides, zero-width marks, tags),
 * private-use and unassigned code points, line and paragraph separators,
 * spaces other than U+0020, default-ignorable characters (variation selectors,
 * fillers) and blank-looking symbols.
 */
const HIDDEN_CLASS =
  "\\p{C}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}" +
  "\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\u2800\\u{1d159}\\u{16fe4}";
const HIDDEN = new RegExp(`[${HIDDEN_CLASS}]`, "u");
const HIDDEN_ALL = new RegExp(`[${HIDDEN_CLASS}]`, "gu");

/** A combining mark with nothing visible under it: at the start or on a space. */
const LOOSE_MARK = /(?:^|\s)(\p{M})/u;
const LOOSE_MARK_ALL = /(^|\s)(\p{M}+)/gu;
/** More marks stacked on one letter than any language uses; they can cover
 *  the text around them. */
const STACKED_MARKS = /\p{M}{5,}/u;
const STACKED_MARKS_ALL = /\p{M}{5,}/gu;

const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** True when `text` spans more than one line. */
export function hasLineBreak(text: string): boolean {
  return LINE_BREAK.test(text);
}

function describe(ch: string): string {
  if (LINE_BREAK.test(ch)) return "a line break";
  if (ch === "\t") return "a tab";
  return `an invisible, blank or direction-changing character (U+${codeOf(ch)})`;
}

function codeOf(ch: string): string {
  return (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
}

function codes(text: string): string {
  return [...text].map((ch) => `⟨U+${codeOf(ch)}⟩`).join("");
}

/**
 * Why `cmd` cannot be approved by reading it, or null when it can. A verify
 * command must be a single line of visible text.
 */
export function verifyCommandProblem(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  const hit = HIDDEN.exec(cmd);
  if (hit) {
    return `The verify command contains ${describe(hit[0])}. It must be one line of visible text.`;
  }
  const loose = LOOSE_MARK.exec(cmd);
  if (loose) {
    return `The verify command contains an accent mark with no letter under it (U+${codeOf(loose[1])}). It must be one line of visible text.`;
  }
  if (STACKED_MARKS.test(cmd)) {
    return "The verify command stacks many accent marks on one letter, which can cover other text. It must be one line of visible text.";
  }
  return null;
}

/**
 * `text` with every hidden character and loose or stacked accent mark written
 * out, e.g. `⟨line break⟩` or `⟨U+202E⟩`, and long runs of spaces counted, so
 * nothing can sit out of sight.
 */
export function visibleCommandText(text: string): string {
  return text
    .replace(STACKED_MARKS_ALL, codes)
    .replace(LOOSE_MARK_ALL, (_m, lead: string, marks: string) => lead + codes(marks))
    .replace(HIDDEN_ALL, (ch) =>
      ch === "\n" || ch === "\r" ? "⟨line break⟩" : `⟨U+${codeOf(ch)}⟩`,
    )
    .replace(/ {4,}/g, (run) => ` ⟨${run.length} spaces⟩ `);
}

/** A line that already continues on the next one: `\`, `&&`, `||`, `|`, `;`, `&`. */
const CONTINUES = /[\\&|;]$/;

/** Joining would change what the line means: a heredoc, an open quote, or a
 *  comment that would swallow the lines after it. */
function unsafeToJoin(line: string, last: boolean): boolean {
  const count = (q: string) => line.split(q).length - 1;
  return (
    line.includes("<<") ||
    (!last && /(?:^|[\s;])(?:then|do|else)$|[({]$/.test(line)) ||
    count("'") % 2 === 1 ||
    count('"') % 2 === 1 ||
    (!last && /(?:^|\s)#/.test(line))
  );
}

/**
 * The command as one line when only line breaks, comment lines, tabs or odd
 * spaces are wrong with it; null when nothing needs fixing or joining is unsafe.
 */
export function oneLineVerifyCommand(cmd: string | null | undefined): string | null {
  const trimmed = cmd?.trim();
  if (!trimmed || !verifyCommandProblem(trimmed)) return null;
  const lines = trimmed
    .split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((l) => l.replace(/[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, " ").trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.some((l, i) => unsafeToJoin(l, i === lines.length - 1))) return null;
  let joined = "";
  for (const line of lines) {
    if (!joined) joined = line;
    else if (joined.endsWith("\\")) joined = `${joined.slice(0, -1).trimEnd()} ${line}`;
    else if (CONTINUES.test(joined) || /^(?:&&|\|)/.test(line))
      joined = `${joined} ${line}`;
    else joined = `${joined} && ${line}`;
  }
  return joined && !verifyCommandProblem(joined) ? joined : null;
}
