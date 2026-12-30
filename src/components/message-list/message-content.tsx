import { containsUserCode } from "../../lib/markdown";
import { splitThought } from "../../lib/thinking";
import type { Message } from "../../types";
import { Markdown, UserMarkdown } from "../Markdown";
import { ShownText } from "../ShownText";

/** What Copy and Pin take: the reply without its hidden reasoning. */
export function answerText(m: Message): string {
  return m.role === "assistant" ? splitThought(m.content).answer : m.content;
}

/** The model's reasoning, folded once it is complete. */
export function ThinkingDisclosure({
  thought,
  open,
}: {
  thought: string;
  /** Still being written. */
  open: boolean;
}) {
  if (!thought) return null;
  return (
    <details className="thinking-disclosure" open={open} data-testid="thinking">
      <summary className="thinking-summary">
        {open ? "Thinking…" : "Thought for a moment"}
      </summary>
      <div className="thinking-body">
        <ShownText text={thought} />
      </div>
    </details>
  );
}

/** Completed assistant prose: the reasoning, folded, above the answer. */
export function AssistantContent({ content }: { content: string }) {
  const { thought, answer } = splitThought(content);
  return (
    <div className="content markdown">
      <ThinkingDisclosure thought={thought} open={false} />
      {answer.trim() && <Markdown text={answer} />}
    </div>
  );
}

/** The prose of a turn that also made tool calls, or nothing without any. */
export function AssistantToolCallContent({ content }: { content: string }) {
  const { thought, answer } = splitThought(content);
  if (!thought && !answer.trim()) return null;
  return (
    <div className="message assistant">
      <AssistantContent content={content} />
    </div>
  );
}

/** User message body. Prose stays literal text, in a bubble with
 *  `white-space: pre-wrap`; only a message with code is marked up. */
export function UserContent({ content }: { content: string }) {
  return containsUserCode(content) ? (
    <UserMarkdown className="content markdown user-code" text={content} />
  ) : (
    <div className="content">
      <ShownText text={content} />
    </div>
  );
}
