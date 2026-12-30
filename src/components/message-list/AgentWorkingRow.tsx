import { useEffect, useState } from "react";

/** How long nothing may appear before the row says that this is normal. */
const QUIET_HINT_MS = 30_000;

/**
 * "Thinking…" under a running agent. A model writing a file sends nothing until
 * the whole file is done, so after a quiet spell the row says so instead of
 * looking stuck. `progress` changes whenever something new arrives.
 */
export function AgentWorkingRow({
  status,
  progress,
}: {
  status: "thinking" | "tool";
  progress: string;
}) {
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    setQuiet(false);
    const t = setTimeout(() => setQuiet(true), QUIET_HINT_MS);
    return () => clearTimeout(t);
  }, [status, progress]);
  return (
    <div className="agent-thinking-row">
      <span
        className="mb-spinner"
        style={{ width: 12, height: 12, borderWidth: 1.5 }}
      />
      <span>
        {status === "tool"
          ? "Running tools…"
          : quiet
            ? "Still working. A model shows nothing here while it writes a file. Stop ends the run."
            : "Thinking…"}
      </span>
    </div>
  );
}
