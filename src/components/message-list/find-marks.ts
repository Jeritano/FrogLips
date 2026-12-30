/*
 * Find marks the text the way it is drawn (plain, markdown or highlighted
 * code), so a hit is always something the user sees. Only message text is
 * searched, not the controls around it. The reply being written is left alone:
 * React holds its text nodes, and replacing one would stop the reply updating
 * or crash the list.
 */

const FIND_HIT_CLASS = "find-hit";
export const FIND_CURRENT_CLASS = "find-current";

/** Takes the marks under `root` away again. */
export function clearFindMarks(root: HTMLElement): void {
  const marks = root.querySelectorAll(`mark.${FIND_HIT_CLASS}`);
  for (const mark of Array.from(marks)) {
    const parent = mark.parentNode;
    if (!parent) continue;
    // This DOM belongs to React, which may have replaced it meanwhile. Then
    // these calls throw: leave a stray mark rather than crash the list.
    try {
      parent.replaceChild(
        mark.ownerDocument.createTextNode(mark.textContent ?? ""),
        mark,
      );
      parent.normalize();
    } catch {
      /* node already reconciled by React — skip */
    }
  }
}

/** Puts a <mark> around every place in the message text that says `query`, in
 *  upper or lower case. Returns the marks from top to bottom. */
export function applyFindMarks(root: HTMLElement, query: string): HTMLElement[] {
  const marks: HTMLElement[] = [];
  if (!query) return marks;
  const needle = query.toLowerCase();
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const text = node.nodeValue;
      if (!text || !text.toLowerCase().includes(needle)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.parentElement?.closest(".message .content")) {
        return NodeFilter.FILTER_REJECT;
      }
      // Skip controls, closed "Thought" boxes, the live reply, scripts/styles
      // and existing marks.
      let p: HTMLElement | null = node.parentElement;
      while (p && p !== root) {
        const tag = p.tagName;
        if (
          tag === "SCRIPT" ||
          tag === "STYLE" ||
          tag === "MARK" ||
          tag === "BUTTON" ||
          tag === "SUMMARY" ||
          (tag === "DETAILS" && !(p as HTMLDetailsElement).open) ||
          p.classList.contains("code-block-header") ||
          p.classList.contains("streaming-plain")
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        p = p.parentElement;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  // Collect first (mutating during walk invalidates the walker).
  const targets: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) targets.push(n as Text);

  for (const node of targets) {
    const text = node.nodeValue ?? "";
    const lower = text.toLowerCase();
    const frag = doc.createDocumentFragment();
    let last = 0;
    let idx = lower.indexOf(needle, last);
    while (idx !== -1) {
      if (idx > last)
        frag.appendChild(doc.createTextNode(text.slice(last, idx)));
      const mark = doc.createElement("mark");
      mark.className = FIND_HIT_CLASS;
      mark.textContent = text.slice(idx, idx + needle.length);
      frag.appendChild(mark);
      marks.push(mark);
      last = idx + needle.length;
      idx = lower.indexOf(needle, last);
    }
    if (last < text.length)
      frag.appendChild(doc.createTextNode(text.slice(last)));
    // Guard against a node React already reconciled out from under us.
    try {
      node.parentNode?.replaceChild(frag, node);
    } catch {
      /* stale node — skip this match */
    }
  }
  return marks;
}
