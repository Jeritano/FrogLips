/** What a chat is called until its first message names it. Matches
 *  `DEFAULT_CONVERSATION_TITLE` in src-tauri/src/history.rs. */
export const NEW_CHAT_TITLE = "New chat";

/** Longest name taken from a message, as `derive_title` there has it. */
const LONGEST = 48;

/** What to call the chat a message is sent in: its title, or the start of the
 *  message while that is what is about to name it. */
export function chatName(title: string, message: string): string {
  if (title.trim() && title !== NEW_CHAT_TITLE) return title;
  const words = message.trim().split(/\s+/).join(" ");
  const letters = Array.from(words);
  if (letters.length <= LONGEST) return words || title;
  const cut = letters.slice(0, LONGEST).join("");
  const space = cut.lastIndexOf(" ");
  return `${space > 0 ? cut.slice(0, space) : cut}…`;
}
