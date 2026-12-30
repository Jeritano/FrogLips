import { useState } from "react";
import { Input } from "../ui";

/** A number box that keeps the text as typed. In-range values are handed on at
 *  once; anything else is clamped, or dropped if unreadable, on leaving. */
export function NumberField({
  value,
  min,
  max,
  step,
  onCommit,
}: {
  value: number;
  min: number;
  max?: number;
  step?: number;
  onCommit: (n: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const top = max ?? Number.MAX_SAFE_INTEGER;
  return (
    <Input
      type="number"
      min={min}
      max={max}
      step={step}
      value={text ?? String(value)}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && n >= min && n <= top) onCommit(n);
      }}
      onBlur={() => {
        if (text !== null && text !== "" && Number.isFinite(Number(text)))
          onCommit(Math.min(top, Math.max(min, Number(text))));
        setText(null);
      }}
    />
  );
}
