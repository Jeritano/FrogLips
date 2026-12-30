import { useCallback, useState } from "react";
import { chatComposerProps } from "../../lib/agent-loop/pasted-text";

/**
 * Guidance for an agent run while it works, added at its next step without
 * stopping it. Shown during a run only; an unsent draft is kept for the next.
 */
export function SteeringRow({
  shown,
  onSteer,
}: {
  shown: boolean;
  /** False when no run could take the text; it then stays in the field. */
  onSteer: (text: string) => boolean;
}) {
  const [text, setText] = useState("");
  /** Says for a moment that the message was queued. */
  const [sent, setSent] = useState(false);
  const submit = useCallback(() => {
    const t = text.trim();
    if (!t) return;
    if (onSteer(t)) {
      setText("");
      setSent(true);
      window.setTimeout(() => setSent(false), 2500);
    }
  }, [text, onSteer]);

  if (!shown) return null;
  return (
    <div className="steering-row" data-testid="steering-row">
      <input
        type="text"
        className="steering-input"
        data-testid="steering-input"
        {...chatComposerProps}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
        placeholder="Steer the running agent (added at the next step, no interrupt)…"
      />
      <button
        type="button"
        className="steering-send"
        data-testid="steering-send"
        onClick={submit}
        disabled={!text.trim()}
        title="Queue this guidance for the next agent step"
      >
        Steer
      </button>
      {sent && (
        <span className="steering-confirm" data-testid="steering-confirm">
          Queued ✓
        </span>
      )}
    </div>
  );
}
