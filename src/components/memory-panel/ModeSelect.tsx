import type { MemoryMode } from "../../types";

/* Plain-language display labels + one-line descriptions. The stored enum
 * VALUES (off/manual/queue/direct) are unchanged — only what the user sees. */
const MODE_OPTIONS: { value: MemoryMode; label: string; desc: string }[] = [
  { value: "off", label: "Off", desc: "Memory disabled." },
  {
    value: "manual",
    label: "Suggest",
    desc: "Recalls memories; add them yourself.",
  },
  {
    value: "queue",
    label: "Review",
    desc: "Auto-extracts into a queue you approve.",
  },
  { value: "direct", label: "Auto", desc: "Auto-extracts and auto-approves, except facts from turns it can tell read tools, files, images or documents, which wait for your approval. Use Review for chats with content you don't trust." },
];

/** What happens with facts from a chat, and what the choice means. */
export function ModeSelect({
  mode,
  onChange,
}: {
  mode: MemoryMode;
  onChange: (m: MemoryMode) => void;
}) {
  return (
    <>
      <div className="memory-mode-row">
        <label className="memory-mode-label">Mode</label>
        <select
          value={mode}
          onChange={(e) => onChange(e.target.value as MemoryMode)}
        >
          {MODE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div className="memory-mode-desc" data-testid="memory-mode-desc">
        {MODE_OPTIONS.find((o) => o.value === mode)?.desc}
      </div>
    </>
  );
}
