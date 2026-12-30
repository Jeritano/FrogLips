import type { DiagEntry } from "../../lib/diagnostics";

/** How many entries go into a bug report. */
export const COPY_TAIL = 50;

/**
 * Copies the newest entries as JSON, newest first whatever the order on
 * screen, and returns the line that says how it went.
 */
export async function copyEntries(entries: DiagEntry[]): Promise<string> {
  const tail = [...entries].sort((a, b) => b.ts - a.ts).slice(0, COPY_TAIL);
  const json = JSON.stringify(tail, null, 2);
  const copied = `Copied ${tail.length} entr${tail.length === 1 ? "y" : "ies"}`;
  try {
    await navigator.clipboard.writeText(json);
    return copied;
  } catch {
    // Fallback: select-and-copy via a hidden textarea so the user still
    // gets something usable when the clipboard API is blocked.
    const ta = document.createElement("textarea");
    try {
      ta.value = json;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      if (!document.execCommand("copy")) throw new Error("copy refused");
      return `${copied} (fallback)`;
    } catch {
      // eslint-disable-next-line no-console
      console.warn("[diagnostics] copy fallback failed:", json);
      return "Copy failed — see console";
    } finally {
      ta.remove();
    }
  }
}
