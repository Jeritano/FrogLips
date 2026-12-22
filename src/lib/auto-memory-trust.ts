import { holdsAppFence, holdsOutsideBlocks } from "./agent-loop/outside-text";
import { userMessageHoldsPaste } from "./agent-loop/pasted-text";
import type { ChatImage, Message, MessageProvenance } from "../types";

/** True when a user message holds text the user did not type: pasted text,
 *  file bodies or fenced data. The same rule the site guard uses. */
export function userTextHoldsOutside(
  text: string,
  provenance?: Message["provenance"],
): boolean {
  return userMessageHoldsPaste(text, provenance) || holdsOutsideBlocks(text);
}

/** True when a user row carries anything besides the text the user typed. */
function userRowHasExternal(m: Message): boolean {
  if ((m.images?.length ?? 0) > 0) return true;
  return typeof m.content === "string" && userTextHoldsOutside(m.content, m.provenance);
}

/**
 * Whether a turn's context held content the user did not type: attached
 * images, file bodies, pasted text, document excerpts, tool output, rows
 * imported from a backup, or any row holding a block the app fenced, such as a
 * carried-over summary (this turn or earlier in the chat). An earlier reply
 * whose saved record says its own context held such content counts too, so
 * the rule holds after the chat is reopened. Auto memory saves facts from such
 * a turn as pending, never active. A reply that only mentions such content
 * does not count.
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
  if (userTextHoldsOutside(opts.text)) return true;
  return opts.history.some(
    (m) =>
      m.role === "tool" ||
      m.provenance?.imported === true ||
      (typeof m.content === "string" && holdsAppFence(m.content)) ||
      (m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0) ||
      (m.role === "assistant" && m.provenance?.outsideContext === true) ||
      (m.role === "user" && userRowHasExternal(m)),
  );
}

/** The record saved with a reply: whether the context it was written from held
 *  content the user did not type (see {@link turnHasExternalContent}). */
export function replyProvenance(external: boolean): MessageProvenance {
  return external ? { outsideContext: true } : {};
}
