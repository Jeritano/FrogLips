import { memo } from "react";
import { revealHiddenChars } from "../lib/hidden-text";

/** Text as a reviewer must see it: every character that is removed before a
 *  model reads it is written out as a marked label. */
export const VisibleText = memo(function VisibleText({ text }: { text: string }) {
  return (
    <>
      {revealHiddenChars(text).map((p, i) =>
        p.hidden ? (
          <mark key={i} className="agent-hidden-char" data-testid="hidden-char">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
});
