/* The `---`/`+++` headers of a unified diff, read exactly as the native
 * apply_patch parser reads them (src-tauri/src/agent/fs.rs `patch_lines`,
 * `header_path`). src-tauri/patch-header-fixture.json pins both sides. */

export type PatchHeaderSide = "---" | "+++";

export interface PatchHeader {
  side: PatchHeaderSide;
  /** Text before the first tab, trimmed, without `a/` or `b/`; `/dev/null`
   *  verbatim. */
  path: string;
}

export interface PatchHeaders {
  headers: PatchHeader[];
  /** A header holds a character the native parser refuses, so the patch
   *  will not apply and its files cannot be listed reliably. */
  unreadable: boolean;
}

/** A control character other than tab, a line or paragraph separator, or a
 *  format or default-ignorable character: refused in a header on both sides.
 *  The ranges are listed in src-tauri/patch-header-fixture.json; see
 *  headerHasUnreadableChar for the joiners and selectors a name may hold. */
export const UNREADABLE_HEADER_CHAR =
  /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u00AD\u034F\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u115F-\u1160\u17B4-\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/u;

/** Joiners (ZWNJ, ZWJ) and text/emoji presentation selectors: part of
 *  ordinary names (Persian words, emoji), refused only where nothing visible
 *  carries them. Listed in the fixture's `joining_chars`. */
export const HEADER_JOINING_CHAR = /^[\u200C\u200D\uFE0E\uFE0F]$/u;
const SELECTOR_CHAR = /^[\uFE0E\uFE0F]$/u;
const WHITE_SPACE = /^\p{White_Space}$/u;

/** A character a joiner or selector can attach to: not white space, `/` or
 *  `.`, not itself a joiner, selector or unreadable character. */
function isBaseChar(c: string | undefined): boolean {
  return (
    c !== undefined &&
    !WHITE_SPACE.test(c) &&
    c !== "/" &&
    c !== "." &&
    !HEADER_JOINING_CHAR.test(c) &&
    !UNREADABLE_HEADER_CHAR.test(c)
  );
}

/** Whether a header line holds a character neither side may read. A selector
 *  must follow a base character; a joiner must sit between a base character
 *  (or a selector, itself attached) and a base character. Every other
 *  character of UNREADABLE_HEADER_CHAR is refused wherever it appears. Same
 *  rule as fs.rs `header_has_unreadable_char`. */
export function headerHasUnreadableChar(line: string): boolean {
  const cs = Array.from(line);
  return cs.some((c, i) => {
    if (!HEADER_JOINING_CHAR.test(c)) return UNREADABLE_HEADER_CHAR.test(c);
    const prev = cs[i - 1];
    if (SELECTOR_CHAR.test(c)) return !isBaseChar(prev);
    const before = isBaseChar(prev) || (prev !== undefined && SELECTOR_CHAR.test(prev));
    return !(before && isBaseChar(cs[i + 1]));
  });
}

/** What the native apply_patch says about such a header. */
export const UNREADABLE_HEADER_MESSAGE =
  "a file header in the patch contains a line break, control or invisible character; name each file in plain text";

/** Lines of a patch: split at `\n`, one trailing `\r` dropped from each, no
 *  empty line after a final `\n`. */
export function patchLines(patch: string): string[] {
  if (patch === "") return [];
  const body = patch.endsWith("\n") ? patch.slice(0, -1) : patch;
  return body.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** The header a line is, `null` for any other line, `"unreadable"` for a
 *  header the native parser refuses. */
export function headerOfLine(line: string): PatchHeader | "unreadable" | null {
  const side: PatchHeaderSide | null = line.startsWith("--- ")
    ? "---"
    : line.startsWith("+++ ")
      ? "+++"
      : null;
  if (!side) return null;
  if (headerHasUnreadableChar(line)) return "unreadable";
  const rest = line.slice(4);
  const p = (rest.split("\t")[0] ?? rest).trim();
  const path =
    p !== "/dev/null" && (p.startsWith("a/") || p.startsWith("b/"))
      ? p.slice(2)
      : p;
  return { side, path };
}

/** Old and new line counts of a `@@ -a,b +c,d @@` line; an absent count is 1,
 *  and a hunk line without ranges has none. */
function hunkCounts(line: string): [number, number] {
  const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
  return m ? [Number(m[1] ?? 1), Number(m[2] ?? 1)] : [0, 0];
}

export function readPatchHeaders(patch: string): PatchHeaders {
  const headers: PatchHeader[] = [];
  let unreadable = false;
  const lines = patchLines(patch);
  // Lines the open hunk still has to hold, by its `@@` counts. While one side
  // has lines left, "--- x" removes "-- x" and "+++ x" adds "++ x". A `---`,
  // `+++`, `@@` run is read as the next file even then, in case the counts
  // were written too high.
  let oldLeft = 0;
  let newLeft = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (oldLeft > 0 || newLeft > 0) {
      const nextFile =
        line.startsWith("--- ") &&
        lines[i + 1]?.startsWith("+++ ") === true &&
        lines[i + 2]?.startsWith("@@") === true;
      if (line.startsWith("-") && oldLeft > 0 && !nextFile) {
        oldLeft--;
        continue;
      }
      if (line.startsWith("+") && newLeft > 0) {
        newLeft--;
        continue;
      }
      if (line === "" || line.startsWith(" ")) {
        oldLeft--;
        newLeft--;
        continue;
      }
      if (line.startsWith("\\")) continue;
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith("@@")) {
      [oldLeft, newLeft] = hunkCounts(line);
      continue;
    }
    const h = headerOfLine(line);
    if (h === "unreadable") unreadable = true;
    else if (h) headers.push(h);
  }
  return { headers, unreadable };
}
