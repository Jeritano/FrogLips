import { typedTextOnly } from "./chat-router";
import type { Message } from "../types";

/**
 * Whether a turn's context held content the user did not type: attached file
 * bodies, document excerpts, or tool output (this turn or earlier in the
 * chat). Auto memory saves facts from such a turn as pending, never active.
 */
export function turnHasExternalContent(opts: {
  text: string;
  history: readonly Message[];
  ragUsed?: boolean;
  toolOutputSeen?: boolean;
}): boolean {
  if (opts.toolOutputSeen || opts.ragUsed) return true;
  if (typedTextOnly(opts.text) !== opts.text) return true;
  return opts.history.some(
    (m) =>
      m.role === "tool" ||
      (m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0) ||
      (m.role === "user" &&
        typeof m.content === "string" &&
        typedTextOnly(m.content) !== m.content),
  );
}
