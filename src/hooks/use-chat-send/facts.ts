import { logDiag } from "../../lib/diagnostics";
import { extractFacts, saveMemory } from "../../lib/memory-client";
import type { MemoryMode } from "../../types";
import type { CurrentSend } from "./types";

/**
 * In the modes that remember by themselves, extract memory facts from an
 * answered send and save them. Facts from a turn whose context held tool
 * output, attached files, images or document excerpts (`external`) wait for
 * approval even in Auto mode. `source` only tags the diagnostics line. Fires
 * `onAdded` when at least one new (non-dedup) memory landed.
 */
export async function rememberFacts(
  send: CurrentSend,
  reply: string,
  o: {
    mode: MemoryMode;
    external: boolean;
    source: string;
    onAdded?: () => void;
  },
) {
  if (o.mode !== "queue" && o.mode !== "direct") return;
  const queued = o.external || o.mode === "queue";
  const convId = send.conv.id;
  try {
    const facts = await extractFacts(
      send.text,
      reply,
      convId,
      send.ctrl.signal,
    );
    if (!facts.length) return;
    let added = 0;
    for (const f of facts) {
      try {
        const r = await saveMemory({
          content: f.fact,
          conversationId: convId,
          tags: queued ? "auto,pending" : "auto",
          status: queued ? "pending" : "active",
        });
        if (!r.deduped) added++;
      } catch (err) {
        logDiag({
          level: "warn",
          source: "memory-extract",
          message: `${o.source} saveMemory failed for an extracted fact`,
          detail: err,
        });
      }
    }
    if (added > 0) o.onAdded?.();
  } catch (err) {
    logDiag({
      level: "warn",
      source: "memory-extract",
      message: `${o.source} extractFacts pipeline rejected`,
      detail: err,
    });
  }
}
