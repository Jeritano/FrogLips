import { stripHiddenChars } from "./hidden-text";

/** Class of the empty element that stands in a view for a removed character;
 *  CSS draws its `data-hidden` label, so the label is never selected text. */
export const HIDDEN_MARK_CLASS = "hidden-char-mark";
/** Tooltip of a mark in code. */
export const CODE_MARK_TITLE =
  "Hidden character, shown as a mark. It is left out when you copy or download the code.";
/** Tooltip of a mark in other text. */
export const TEXT_MARK_TITLE =
  "Hidden character that changes the order text is drawn in, shown as a mark. It is left out when you copy the message.";

/** Text as Copy and Download hand it out: without the hidden, bidi and control
 *  characters that views show as marks, so a paste holds what was shown. */
export function shownText(text: string): string {
  return stripHiddenChars(text);
}

/** Put {@link shownText} of `text` on the clipboard. False when that fails. */
export async function copyShownText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(shownText(text));
    return true;
  } catch {
    return false;
  }
}
