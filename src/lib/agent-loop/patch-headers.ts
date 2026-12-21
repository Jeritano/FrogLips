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

/** A control character other than tab, a line or paragraph separator, or an
 *  invisible format character: refused in a header on both sides. */
const UNREADABLE_HEADER_CHAR =
  /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u180E\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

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
  if (UNREADABLE_HEADER_CHAR.test(line)) return "unreadable";
  const rest = line.slice(4);
  const p = (rest.split("\t")[0] ?? rest).trim();
  const path =
    p !== "/dev/null" && (p.startsWith("a/") || p.startsWith("b/"))
      ? p.slice(2)
      : p;
  return { side, path };
}

export function readPatchHeaders(patch: string): PatchHeaders {
  const headers: PatchHeader[] = [];
  let unreadable = false;
  for (const line of patchLines(patch)) {
    const h = headerOfLine(line);
    if (h === "unreadable") unreadable = true;
    else if (h) headers.push(h);
  }
  return { headers, unreadable };
}
