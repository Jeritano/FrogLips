/* ── Command text the user can read in full ──────────────────────────────────
 *
 * A card's verify command is approved by reading it. These checks make sure
 * what is shown is everything that runs: one line, no characters that are
 * invisible or that reorder the text on screen. Import-free so the loader, the
 * runner and the editor share it.
 */

/**
 * Line breaks and other controls, format characters (bidi overrides,
 * zero-width marks, soft hyphen, tags), separators, spaces other than U+0020,
 * variation selectors and blank-looking letters.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

function describe(ch: string): string {
  if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
    return "a line break";
  }
  if (ch === "\t") return "a tab";
  return `an invisible or direction-changing character (U+${codeOf(ch)})`;
}

function codeOf(ch: string): string {
  return (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Why `cmd` cannot be approved by reading it, or null when it can. A verify
 * command must be a single line of visible text.
 */
export function verifyCommandProblem(cmd: string | null | undefined): string | null {
  if (!cmd) return null;
  const hit = HIDDEN.exec(cmd);
  return hit
    ? `The verify command contains ${describe(hit[0])}. It must be one line of visible text.`
    : null;
}

/**
 * `text` with every hidden character written out, e.g. `⟨line break⟩` or
 * `⟨U+202E⟩`, and long runs of spaces counted, so nothing can sit out of sight.
 */
export function visibleCommandText(text: string): string {
  return text
    .replace(HIDDEN_ALL, (ch) =>
      ch === "\n" || ch === "\r" ? "⟨line break⟩" : `⟨U+${codeOf(ch)}⟩`,
    )
    .replace(/ {4,}/g, (run) => ` ⟨${run.length} spaces⟩ `);
}
