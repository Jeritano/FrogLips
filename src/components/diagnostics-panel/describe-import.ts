import type { ImportSummary } from "../../lib/tauri-api";

/** One-line import result, calling out what needs the user's review. */
export function describeImport(src: string, sum: ImportSummary): string {
  const parts = [
    `Imported ${sum.conversations} conversation(s), ${sum.messages} message(s) and ${sum.memories} memory item(s) from ${src}.`,
  ];
  if (sum.memories_pending > 0) {
    parts.push(
      `${sum.memories_pending} memory item(s) are waiting for review in the Memory panel and are not used until you approve them.`,
    );
  }
  if (sum.system_prompts_held > 0) {
    parts.push(
      `${sum.system_prompts_held} conversation(s) came with a system prompt; it is held in that conversation's Params panel until you accept it.`,
    );
  }
  if (sum.hidden_rows_skipped > 0) {
    parts.push(
      `${sum.hidden_rows_skipped} hidden agent-run row(s) were left out.`,
    );
  }
  if (sum.memories_skipped > 0) {
    parts.push(
      `${sum.memories_skipped} memory item(s) tied to a conversation not in the file were left out.`,
    );
  }
  return parts.join(" ");
}
