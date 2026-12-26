/** A reply's `<think>…</think>` reasoning, apart from its answer. Reasoning
 *  models write it inline; for a separate `reasoning` field the clients add the
 *  same tags. Only one that leads the reply counts: one mentioned further in is
 *  part of the answer. */
export interface SplitThought {
  /** Reasoning text (sans tags), or "" when none present. */
  thought: string;
  answer: string;
  /** True while there is no closing tag yet. */
  open: boolean;
}

const OPEN_RE = /^\s*<think>/i;
const CLOSE_RE = /<\/think>/i;

export function splitThought(content: string): SplitThought {
  const start = OPEN_RE.exec(content);
  if (!start) return { thought: "", answer: content, open: false };
  const inner = content.slice(start[0].length);
  const close = CLOSE_RE.exec(inner);
  if (!close) return { thought: inner.trim(), answer: "", open: true };
  return {
    thought: inner.slice(0, close.index).trim(),
    answer: inner.slice(close.index + close[0].length).replace(/^\n+/, ""),
    open: false,
  };
}
