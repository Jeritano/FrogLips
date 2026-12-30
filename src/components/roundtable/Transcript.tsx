import { memo } from "react";
import { useCodeBlockButtons } from "../../hooks/useCodeBlockButtons";
import { useWorkspaceRoot } from "../../hooks/useWorkspaceRoot";
import { Markdown } from "../Markdown";
import { ShownText } from "../ShownText";
import type { Seat, Turn } from "../../lib/roundtable/types";

/**
 * One turn. Memoized: the run provider keeps finished turns as the same object
 * while a later one streams, so a finished turn's Markdown is parsed once and
 * not again with every piece of text that arrives.
 */
const TurnBubble = memo(function TurnBubble({ turn: t }: { turn: Turn }) {
  return (
    <div
      className={`rt-bubble rt-${t.kind}${t.status === "error" ? " rt-err" : ""}`}
      style={{ ["--seat" as string]: t.color }}
    >
      <div className="rt-bubble-head">
        <span className="rt-dot" /> {t.speaker}
        {t.status === "streaming" && (
          <span className="rt-typing"> · typing…</span>
        )}
        {t.status === "error" && (
          <span className="rt-typing"> · {t.error ?? "failed"}</span>
        )}
      </div>
      {t.status === "streaming" ? (
        <div className="rt-bubble-body rt-streaming">
          <ShownText text={t.text} />
          <span className="rt-cursor">▍</span>
        </div>
      ) : (
        <Markdown className="rt-bubble-body markdown" text={t.text} />
      )}
    </div>
  );
});

/** All turns, or `empty` while there are none. */
export function Transcript({ turns, empty }: { turns: Turn[]; empty: string }) {
  const onClick = useCodeBlockButtons(useWorkspaceRoot());
  return (
    <div className="rt-transcript" onClick={onClick}>
      {turns.map((t) => (
        <TurnBubble key={t.id} turn={t} />
      ))}
      {turns.length === 0 && <div className="rt-empty">{empty}</div>}
    </div>
  );
}

/** Who sits at the table, each in the color of their turns. */
export function SeatChips({ seats }: { seats: Seat[] }) {
  return seats.map((s) => (
    <span
      key={s.id}
      className="rt-chip"
      style={{ ["--seat" as string]: s.color }}
    >
      <span className="rt-dot" /> {s.name}
    </span>
  ));
}
