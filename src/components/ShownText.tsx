import { Fragment, memo } from "react";
import { hasDirectionChars, revealHiddenChars } from "../lib/hidden-text";
import { HIDDEN_MARK_CLASS, TEXT_MARK_TITLE } from "../lib/copy-text";

/** Message text drawn in the order it is stored: each character that would
 *  reorder it is shown as an empty mark whose label CSS draws, so Copy and a
 *  selection take the text as shown. */
export const ShownText = memo(function ShownText({ text }: { text: string }) {
  if (!hasDirectionChars(text)) return <>{text}</>;
  return (
    <>
      {revealHiddenChars(text, "direction").map((p, i) =>
        p.hidden ? (
          <span key={i} className={HIDDEN_MARK_CLASS} data-hidden={p.text} title={TEXT_MARK_TITLE} />
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
});
