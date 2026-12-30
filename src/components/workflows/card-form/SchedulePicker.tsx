import { memo } from "react";
import {
  SCHEDULE_HINT,
  schedulePastWarning,
  WEEKDAY_LABELS,
  type ScheduleMode,
} from "./schedule";
import { useNextFire } from "./useNextFire";
import { useScheduleParts } from "./useScheduleParts";

const MODES: Array<[ScheduleMode, string]> = [
  ["manual", "Manual"],
  ["every", "Every"],
  ["daily", "Daily"],
  ["weekly", "Weekly"],
  ["at", "On a date"],
  ["raw", "Advanced"],
];

/**
 * When a card runs by itself: a mode selector that emits the same schedule
 * grammar the Rust scheduler parses, with a raw escape hatch for power users.
 * Each mode has its own fields.
 */
export const SchedulePicker = memo(function SchedulePicker({
  schedule,
  error,
  onChange,
}: {
  schedule: string | null;
  error: string | null;
  onChange: (schedule: string | null) => void;
}) {
  const { parts, change, setMode, toggleDay, setRaw } = useScheduleParts(
    schedule,
    onChange,
  );

  // Shown beneath the picker so the user can confirm a daily/weekly/interval/
  // one-shot fires when they expect. Pure local-time math (mirrors the Rust
  // scheduler's wall clock); null = manual / past one-shot / nothing to show.
  const nextFire = useNextFire(schedule);
  // Soft, non-blocking notice for a past one-shot `at` datetime, not the
  // `wf-field-error` (which gates Save): it just fires once on the next
  // scheduler tick. Worked out here, so it is there as soon as the time passes.
  const warning = error == null ? schedulePastWarning(schedule ?? "") : null;

  return (
    <div className="wf-field">
      <span>Schedule (blank = manual)</span>
      <div
        className="wf-sched-modes"
        role="radiogroup"
        aria-label="Schedule mode"
      >
        {MODES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={parts.mode === value}
            className={`wf-sched-mode${parts.mode === value ? " selected" : ""}`}
            onClick={() => setMode(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* The scheduler is a timer inside the running app (it looks every ~30s),
          so a 9:00 run does not happen while the app is closed. */}
      {parts.mode !== "manual" && (
        <small className="wf-field-hint">
          Scheduled flows run only while Froglips is open and your Mac is awake —
          there is no background service, so a flow won’t fire if the app is quit
          or the Mac is asleep.
        </small>
      )}

      {parts.mode === "every" && (
        <div className="wf-sched-row">
          <input
            type="number"
            min={1}
            step={1}
            aria-label="Interval count"
            value={parts.everyN}
            onChange={(e) => change({ everyN: e.target.value })}
          />
          <select
            aria-label="Interval unit"
            value={parts.everyUnit}
            onChange={(e) =>
              change({ everyUnit: e.target.value as "m" | "h" })
            }
          >
            <option value="m">minutes</option>
            <option value="h">hours</option>
          </select>
        </div>
      )}

      {parts.mode === "daily" && (
        <div className="wf-sched-row">
          <input
            type="time"
            aria-label="Daily time"
            value={parts.dailyTime}
            onChange={(e) => change({ dailyTime: e.target.value })}
          />
        </div>
      )}

      {parts.mode === "weekly" && (
        <>
          <div
            className="wf-sched-days"
            role="group"
            aria-label="Days of the week"
          >
            {WEEKDAY_LABELS.map((label, day) => {
              const selected = parts.weeklyDays.includes(day);
              return (
                <button
                  key={label}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  aria-label={label}
                  className={`wf-sched-day${selected ? " selected" : ""}`}
                  onClick={() => toggleDay(day)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="wf-sched-row">
            <input
              type="time"
              aria-label="Weekly time"
              value={parts.weeklyTime}
              onChange={(e) => change({ weeklyTime: e.target.value })}
            />
          </div>
        </>
      )}

      {parts.mode === "at" && (
        <div className="wf-sched-row">
          <input
            type="datetime-local"
            aria-label="Run-at date and time"
            value={parts.atLocal}
            onChange={(e) => change({ atLocal: e.target.value })}
          />
        </div>
      )}

      {parts.mode === "raw" && (
        <input
          aria-label="Raw schedule"
          value={schedule ?? ""}
          onChange={(e) => setRaw(e.target.value)}
          placeholder="every 30m · daily 09:00 · weekly mon,fri 09:00 · at 2026-06-12T09:00"
          aria-invalid={error != null}
        />
      )}

      {error && (
        <p className="wf-field-error" role="alert">
          {error}
        </p>
      )}
      {warning && (
        <p className="wf-field-hint wf-sched-warn">{warning}</p>
      )}
      {/* Computed next-fire instant — shown for any valid non-manual schedule so
          the user can confirm the daily/weekly/interval/one-shot fires when they
          expect. Suppressed while there's a validation error (the value is
          meaningless then). */}
      {!error && parts.mode !== "manual" && nextFire && (
        <p className="wf-field-hint wf-sched-next" data-testid="wf-sched-next">
          Next run: <strong>{nextFire.toLocaleString()}</strong>
        </p>
      )}
      <small className="wf-field-hint">{SCHEDULE_HINT}</small>
    </div>
  );
});
