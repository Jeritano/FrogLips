/** A `/word` being typed: where the slash is and what follows it so far. */
export interface SlashContext {
  start: number;
  prefix: string;
}

/**
 * The `/word` right before the caret, when it starts the text or follows a
 * space; null otherwise, and then the prompt menu is closed.
 */
export function detectSlashContext(
  value: string,
  caret: number,
): SlashContext | null {
  if (caret === 0) return null;
  let i = caret - 1;
  while (i >= 0) {
    const ch = value[i];
    if (ch === "/") {
      const before = i === 0 ? " " : value[i - 1];
      if (!/\s/.test(before)) return null;
      const prefix = value.slice(i + 1, caret);
      if (!/^[a-zA-Z0-9_-]*$/.test(prefix)) return null;
      return { start: i, prefix };
    }
    if (!/[a-zA-Z0-9_-]/.test(ch)) return null;
    i--;
  }
  return null;
}
