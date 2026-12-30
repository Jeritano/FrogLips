/*
 * Soft wrap of the code blocks that lib/markdown.ts makes. Whether a block is
 * wrapped is kept in its classes only, so it has to be carried over when the
 * page around it is drawn again.
 */

function setWrapped(block: Element, on: boolean): void {
  block.classList.toggle("wrap", on);
  block.querySelector(".code-wrap-btn")?.classList.toggle("active", on);
}

export function toggleWrap(block: Element): void {
  setWrapped(block, !block.classList.contains("wrap"));
}

const codeBlocks = (root: Element) =>
  Array.from(root.querySelectorAll(".code-block"));
const codeOf = (block: Element) =>
  block.querySelector("pre")?.textContent ?? "";

/** The code of the wrapped blocks under `root`, by their place among all of
 *  its blocks. Null when none is wrapped. */
export function wrappedCode(root: Element): Map<number, string> | null {
  if (!root.querySelector(".code-block.wrap")) return null;
  const wrapped = new Map<number, string>();
  codeBlocks(root).forEach((block, i) => {
    if (block.classList.contains("wrap")) wrapped.set(i, codeOf(block));
  });
  return wrapped;
}

/** Wraps the same blocks after `root` was drawn again. A place that holds
 *  other code now is left alone. Returns whether it wrapped any. */
export function wrapAgain(root: Element, wrapped: Map<number, string>): boolean {
  const same = codeBlocks(root).filter((b, i) => wrapped.get(i) === codeOf(b));
  for (const block of same) setWrapped(block, true);
  return same.length > 0;
}
