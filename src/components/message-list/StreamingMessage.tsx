import { memo, useRef } from "react";
import { newStreamScan, splitStreaming } from "../../lib/streaming-split";
import { splitThought } from "../../lib/thinking";
import { LiveMarkdown } from "../Markdown";
import { ShownText } from "../ShownText";
import { ThinkingDisclosure } from "./message-content";

/**
 * The reply being written, with its reasoning apart. Screen readers read each
 * addition when they have finished what they are saying, not the whole reply
 * again.
 */
export const StreamingMessage = memo(function StreamingMessage({
  text,
}: {
  text: string;
}) {
  const { thought, answer, open } = splitThought(text);
  // Finished parts keep their text, so only the newest one is drawn again.
  const scanRef = useRef(newStreamScan());
  const { parts, live, tail } = splitStreaming(answer, scanRef.current);
  return (
    <div
      className="message assistant"
      data-testid="streaming-bubble"
      aria-live="polite"
      aria-atomic="false"
    >
      <div className="content markdown streaming-plain">
        <ThinkingDisclosure thought={thought} open={open} />
        {[...parts, live].map(
          (part, i) =>
            part && (
              <LiveMarkdown key={i} className="streaming-prefix" text={part} />
            ),
        )}
        <ShownText text={tail} />
        <span className="cursor">▍</span>
      </div>
    </div>
  );
});
