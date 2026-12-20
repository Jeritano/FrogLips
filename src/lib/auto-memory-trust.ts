import { typedTextOnly } from "./chat-router";
import type { ChatImage, Message } from "../types";

/** True when a user row carries anything besides the text the user typed. */
function userRowHasExternal(m: Message): boolean {
  if ((m.images?.length ?? 0) > 0) return true;
  return typeof m.content === "string" && typedTextOnly(m.content) !== m.content;
}

/**
 * Whether a turn's context held content the user did not type: attached
 * images, file bodies, document excerpts, or tool output (this turn or earlier
 * in the chat). Auto memory saves facts from such a turn as pending, never active.
 */
export function turnHasExternalContent(opts: {
  text: string;
  history: readonly Message[];
  images?: readonly ChatImage[];
  ragUsed?: boolean;
  toolOutputSeen?: boolean;
}): boolean {
  if (opts.toolOutputSeen || opts.ragUsed) return true;
  if ((opts.images?.length ?? 0) > 0) return true;
  if (typedTextOnly(opts.text) !== opts.text) return true;
  return opts.history.some(
    (m) =>
      m.role === "tool" ||
      (m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0) ||
      (m.role === "user" && userRowHasExternal(m)),
  );
}
