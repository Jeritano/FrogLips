import { countHiddenChars, stripHiddenChars } from "../../../lib/hidden-text";
import { VisibleText } from "../../VisibleText";

/** Characters in a text box that do not show in it; a run removes them
 *  before the model reads the text. */
export function HiddenCharsNote({
  text,
  onRemove,
}: {
  text: string | null | undefined;
  onRemove: (clean: string) => void;
}) {
  const count = text ? countHiddenChars(text) : 0;
  if (!text || count === 0) return null;
  return (
    <div className="wf-field-hint wf-sched-warn" data-testid="wf-hidden-chars">
      This text holds {count} hidden character{count === 1 ? "" : "s"} that the
      box above does not show. A run removes them before the model reads it:
      <pre
        style={{
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          margin: "4px 0",
          fontSize: 12,
        }}
      >
        <VisibleText text={text} />
      </pre>
      <button type="button" className="wf-btn" onClick={() => onRemove(stripHiddenChars(text))}>
        Remove them
      </button>
    </div>
  );
}
