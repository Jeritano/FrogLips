import { stripHiddenChars } from "./hidden-text";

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
