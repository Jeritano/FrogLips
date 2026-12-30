import { FileText, Play, RotateCcw } from "lucide-react";
import type { MemoryMode } from "../../lib/roundtable/types";
import { Badge, Button, Spinner } from "../ui";
import { NumberField } from "./NumberField";
import { PRESETS } from "./presets";
import { SeatCard } from "./SeatCard";
import { MAX_SEATS, MIN_SEATS } from "./seats";
import { Topbar } from "./Topbar";
import type { ModelOptions } from "./useModelOptions";
import type { TableDraft } from "./useTableSettings";

interface Props {
  topbarSlot: HTMLElement | null;
  name: string;
  onRename: (name: string) => void;
  draft: TableDraft;
  models: ModelOptions;
  onBack: () => void;
  outcomeCount: number;
  onShowOutcomes: () => void;
  /** Reset was clicked once and waits for the second click. */
  resetArmed: boolean;
  onReset: () => void;
  /** Why the table did not start. */
  setupErr: string | null;
  /** Why the picked models may be slow together. */
  reloadWarning: string | null;
  onStart: () => void;
}

/** Sets up one table: its seats, topic and limits. */
export function TableEditor({
  topbarSlot,
  name,
  onRename,
  draft,
  models,
  onBack,
  outcomeCount,
  onShowOutcomes,
  resetArmed,
  onReset,
  setupErr,
  reloadWarning,
  onStart,
}: Props) {
  const { seats, topic, memoryMode, maxRounds, maxUsd } = draft.settings;
  return (
    <>
      <Topbar slot={topbarSlot} className="rt-setup-head">
        <button type="button" className="wf-btn" onClick={onBack}>
          ← Tables
        </button>
        <input
          className="wf-name-input"
          value={name}
          onChange={(e) => onRename(e.target.value)}
          placeholder="Roundtable name"
          aria-label="Roundtable name"
        />
        <div className="rt-presets">
          <button
            className="rt-preset-btn"
            onClick={onShowOutcomes}
            title="Saved transcripts of this roundtable's past runs"
          >
            <FileText size={16} /> Outcomes
            {outcomeCount > 0 ? ` (${outcomeCount})` : ""}
          </button>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              className="rt-preset-btn"
              onClick={() => draft.applyPreset(p)}
            >
              {p.label}
            </button>
          ))}
          <button
            className="rt-preset-btn"
            onClick={onReset}
            title="Restore default seats, topic, and settings"
          >
            <RotateCcw size={16} /> {resetArmed ? "Confirm reset?" : "Reset"}
          </button>
        </div>
      </Topbar>

      {models.error && (
        <div className="rt-err-banner" role="alert">
          {models.error}
        </div>
      )}

      <div className="rt-section-label">
        Participants <span className="rt-hint">(order = turn order)</span>
      </div>
      <div className="rt-seats">
        {seats.map((s) => (
          <SeatCard
            key={s.id}
            seat={s}
            models={models}
            onChange={(patch) => draft.updateSeat(s.id, patch)}
            onRemove={
              seats.length > MIN_SEATS
                ? () => draft.removeSeat(s.id)
                : undefined
            }
          />
        ))}
      </div>
      {seats.length < MAX_SEATS && (
        <Button size="sm" variant="secondary" onClick={draft.addSeat}>
          + Add participant
        </Button>
      )}

      <div className="rt-section-label">Topic</div>
      <textarea
        className="rt-topic"
        rows={3}
        placeholder="What should they discuss?"
        value={topic}
        onChange={(e) => draft.update({ topic: e.target.value })}
      />

      <div className="rt-controls-grid">
        <label className="rt-ctl">
          <span>Memory</span>
          <select
            value={memoryMode}
            onChange={(e) =>
              draft.update({ memoryMode: e.target.value as MemoryMode })
            }
          >
            <option value="recent">Recent (cheaper)</option>
            <option value="full">Full (best memory, costs more)</option>
          </select>
        </label>
        <label className="rt-ctl">
          <span>Max rounds</span>
          <NumberField
            min={1}
            max={30}
            value={maxRounds}
            onCommit={(n) => draft.update({ maxRounds: n })}
          />
        </label>
        <label className="rt-ctl">
          <span>$ budget (0 = none)</span>
          <NumberField
            min={0}
            step={0.1}
            value={maxUsd}
            onCommit={(n) => draft.update({ maxUsd: n })}
          />
        </label>
      </div>

      {setupErr && (
        <div className="rt-err-banner" role="alert">
          {setupErr}
        </div>
      )}
      {reloadWarning && <div className="rt-warn-banner">⚠ {reloadWarning}</div>}

      <div className="rt-start-row">
        <Button variant="primary" onClick={onStart} disabled={models.loading}>
          {models.loading ? (
            <Spinner label="Loading" />
          ) : (
            <>
              <Play size={16} /> Start roundtable
            </>
          )}
        </Button>
        <Badge tone="neutral">
          {seats.length} seats · {Math.min(30, Math.max(1, maxRounds))} rounds
        </Badge>
      </div>
    </>
  );
}
