import { X } from "lucide-react";
import { clearDiag, type DiagLevel } from "../../lib/diagnostics";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import { COPY_TAIL } from "./copy-entries";
import type { EntryFilter } from "./useEntryFilter";

const LEVEL_FILTERS: readonly ("all" | DiagLevel)[] = [
  "all",
  "info",
  "warn",
  "error",
] as const;

interface Props {
  filter: EntryFilter;
  onCopy: () => void;
  onClose: () => void;
}

/** The header's controls: filters, order, copy, clear and close. */
export function EntryControls({ filter, onCopy, onClose }: Props) {
  const { level, source, sourceOptions, sortNewestFirst } = filter;
  // Clear asks twice (window.confirm is disabled in Tauri 2's webview).
  const clearConfirm = useTwoClickConfirm();
  const clearArmed = clearConfirm.armed === "clear";
  return (
    <div className="dashboard-controls diag-controls">
      <label className="diag-field">
        Level:&nbsp;
        <select
          data-testid="diag-level"
          value={level}
          onChange={(e) => filter.setLevel(e.target.value as "all" | DiagLevel)}
        >
          {LEVEL_FILTERS.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <label className="diag-field">
        Source:&nbsp;
        <select
          data-testid="diag-source"
          value={source}
          onChange={(e) => filter.setSource(e.target.value)}
        >
          <option value="">any</option>
          {sourceOptions.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        data-testid="diag-sort"
        onClick={() => filter.setSortNewestFirst((v) => !v)}
        title="Toggle sort by timestamp"
      >
        {sortNewestFirst ? "Newest first ↓" : "Oldest first ↑"}
      </button>
      <button
        type="button"
        data-testid="diag-copy"
        onClick={onCopy}
        title={`Copy last ${COPY_TAIL} entries as JSON for bug report`}
      >
        Copy for bug report
      </button>
      <button
        type="button"
        data-testid="diag-clear"
        onClick={() => clearConfirm.request("clear", () => clearDiag())}
        title="Clear all diagnostic entries (two-click confirm)"
        className={clearArmed ? "diag-clear-armed" : undefined}
      >
        {clearConfirm.labelFor("clear", "Clear")}
      </button>
      <button
        className="dashboard-close"
        data-testid="diag-close"
        onClick={onClose}
        aria-label="Close diagnostics"
      >
        <X size={16} />
      </button>
    </div>
  );
}
