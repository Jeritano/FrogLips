import { useState } from "react";

/** The non-blank lines of `text`, as many as a card may have branches. */
const branchLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 8);

/** Keeps what is typed as typed (spaces, a new empty line) and hands on only
 *  the finished lines. */
export function BranchPromptsInput({
  value,
  onChange,
  ...rest
}: {
  value: string[];
  onChange: (lines: string[]) => void;
  rows: number;
  placeholder: string;
}) {
  const stored = value.join("\n");
  const [text, setText] = useState(stored);
  return (
    <textarea
      {...rest}
      value={branchLines(text).join("\n") === stored ? text : stored}
      onChange={(e) => {
        setText(e.target.value);
        onChange(branchLines(e.target.value));
      }}
    />
  );
}
