/* ── Minimal unified-diff generation ───────────────────────────────────────
 *
 * Used by the dry-run edit tooling to show the agent what a suppressed
 * write would have produced, and by the approval window's preview.
 */

/**
 * Minimal unified-diff generator. Not as polished as `diff`'s LCS — produces
 * a serviceable replace-block diff (one `-`/`+` chunk per change). Enough
 * for the agent to see what the dry-run would have written. With `full`,
 * every line of both texts is in the result (unchanged ones as context).
 */
export function makeUnifiedDiff(
  path: string,
  before: string,
  after: string,
  opts: { full?: boolean } = {},
): string {
  if (before === after) {
    const same = `--- a/${path}\n+++ b/${path}\n@@ (no changes) @@\n`;
    return opts.full && before ? same + before.split("\n").map((l) => ` ${l}`).join("\n") : same;
  }
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tailA = a.length - 1;
  let tailB = b.length - 1;
  while (tailA >= head && tailB >= head && a[tailA] === b[tailB]) {
    tailA--;
    tailB--;
  }
  const context = opts.full ? Infinity : 3;
  const ctxStart = Math.max(0, head - context);
  const removed = a.slice(head, tailA + 1);
  const added = b.slice(head, tailB + 1);
  const ctxBefore = a.slice(ctxStart, head);
  const ctxAfterEndA = Math.min(a.length, tailA + 1 + context);
  const ctxAfterEndB = Math.min(b.length, tailB + 1 + context);
  const ctxAfter = a.slice(tailA + 1, ctxAfterEndA);
  // sanity: tail context should match across files (they were equal there)
  void ctxAfterEndB;
  const aHunkLen = ctxBefore.length + removed.length + ctxAfter.length;
  const bHunkLen = ctxBefore.length + added.length + ctxAfter.length;
  const aStart = ctxStart + 1; // 1-indexed
  const bStart = ctxStart + 1;
  const lines: string[] = [];
  lines.push(`--- a/${path}`);
  lines.push(`+++ b/${path}`);
  lines.push(`@@ -${aStart},${aHunkLen} +${bStart},${bHunkLen} @@`);
  for (const l of ctxBefore) lines.push(` ${l}`);
  for (const l of removed) lines.push(`-${l}`);
  for (const l of added) lines.push(`+${l}`);
  for (const l of ctxAfter) lines.push(` ${l}`);
  return lines.join("\n");
}

/** A whole-file write shown as added lines, every one of them; an empty one
 *  says so, since writing nothing still replaces what the file held. */
function writeDiff(path: string, content: string): string {
  const head = `--- a/${path}\n+++ b/${path}\n`;
  if (content === "") return `${head}@@ (empty file) @@`;
  const lines = content.split("\n");
  return `${head}@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
}

/**
 * Build a readable diff preview for a write/edit confirmation modal,
 * SYNCHRONOUSLY from the tool args alone — no file read. For the tools where the
 * before-content isn't in `args` (`write_file`, `write_files`) we render the new
 * content as an all-`+` block; for `edit_file` / `multi_edit` we diff each
 * `old_string` → `new_string` with every line of both kept; for `apply_patch`
 * the supplied patch already IS a unified diff. Returns `null` for tools without
 * a diff-able preview so the modal falls back to the plain summary + raw args.
 *
 * The preview is never shortened: every character of the text it covers is in
 * it, because the approval window leaves that text to the preview.
 *
 * This is presentation-only: the authoritative dry-run preview (which reads the
 * real on-disk before-content) still lives in `dry-run.ts`.
 */
export function buildConfirmDiff(
  name: string,
  args: Record<string, unknown>,
): string | null {
  const str = (k: string, src: unknown = args): string => {
    const v = src !== null && typeof src === "object" ? (src as Record<string, unknown>)[k] : null;
    return typeof v === "string" ? v : "";
  };
  const edit = (path: string, e: unknown) =>
    makeUnifiedDiff(path, str("old_string", e), str("new_string", e), { full: true });
  switch (name) {
    case "write_file":
      return writeDiff(str("path") || "(file)", str("content"));
    case "write_files": {
      const files: unknown[] = Array.isArray(args.files) ? args.files : [];
      if (files.length === 0) return null;
      return files
        .map((f) => writeDiff(str("path", f) || "(file)", str("content", f)))
        .join("\n\n");
    }
    case "edit_file":
      return edit(str("path") || "(file)", args);
    case "multi_edit": {
      const path = str("path") || "(file)";
      const edits: unknown[] = Array.isArray(args.edits) ? args.edits : [];
      if (edits.length === 0) return null;
      return edits.map((e) => edit(path, e)).join("\n\n");
    }
    case "apply_patch": {
      const patch = str("patch");
      return patch || null;
    }
    default:
      return null;
  }
}
