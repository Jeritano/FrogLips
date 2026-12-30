import { isReadOnlyTool } from "../dispatch";
import { isToolStalling } from "../runner-helpers";

const READ_ONLY_CACHE_CAP = 256;

/** False for a result that says it failed: keeping one would hide a retry. */
function worthKeeping(result: string): boolean {
  try {
    const r = JSON.parse(result) as { ok?: boolean } | null;
    return !(r && r.ok === false);
  } catch {
    return true; // Not JSON: plain text a tool read.
  }
}

/**
 * What the run has read since its last change: the results of read-only
 * calls, so the same call again costs nothing, and how often each file or
 * search was read, so a run that keeps re-reading one is told to stop.
 */
export class ReadMemory {
  /** Oldest first, which is what a full cache drops. */
  private readonly results = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  /**
   * What a call's result is kept under; null when it is not kept.
   * `load_claude_skill` is read-only but narrows what the run may call, so it
   * always runs. Keys are sorted: models write the same arguments in any order.
   */
  keyOf(name: string, args: Record<string, unknown>): string | null {
    if (!isReadOnlyTool(name) || name === "load_claude_skill") return null;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(args).sort()) sorted[k] = args[k];
    return `${name}::${JSON.stringify(sorted)}`;
  }

  get(key: string | null): string | undefined {
    return key == null ? undefined : this.results.get(key);
  }

  keep(key: string | null, result: string): void {
    if (key == null || !worthKeeping(result)) return;
    if (!this.results.has(key) && this.results.size >= READ_ONLY_CACHE_CAP) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) this.results.delete(oldest);
    }
    this.results.set(key, result);
  }

  /** Count this read. Returns what to tell the model when it was one too many
   *  of the same file or search, else null. */
  countRead(name: string, args: Record<string, unknown>): string | null {
    const stall = isToolStalling(name, args, this.counts);
    if (!stall.stalling) return null;
    return stall.tool === "search_files"
      ? `search_files has been run ${stall.count} times for the same pattern ('${stall.key}'). You already have these results — stop repeating the search and act on what you found, or answer the user now.`
      : stall.tool === "read_file"
        ? `read_file has been called ${stall.count} times for '${stall.key}'. Stop chunking — call read_file ONCE without 'limit' to read up to 65536 bytes, then continue only if total_bytes > 65536. If you have enough context, answer the user now.`
        : `${stall.tool} has been called ${stall.count} times for '${stall.key}'. Stop chunking — you already have this content. Act on it, or answer the user now.`;
  }

  /** Something may have changed: no earlier read counts any more. */
  forget(): void {
    this.results.clear();
    this.counts.clear();
  }
}
