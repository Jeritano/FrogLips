import { useEffect, useRef, useState } from "react";
import {
  decodeSchedule,
  WEEKDAY_TOKENS,
  type ScheduleMode,
  type ScheduleParts,
} from "./schedule";

/**
 * The mode and the field values of the schedule picker. On open they are
 * decoded from the stored string (see `decodeSchedule`) so editing round-trips;
 * the canonical value lives on the card's `schedule` field.
 *
 * Switching mode immediately re-emits a schedule string for the new mode (so
 * the parent + validator stay in sync) EXCEPT for "manual" (emits null) and
 * "raw" (leaves the stored value untouched so the user can hand-edit it).
 */
export function useScheduleParts(
  schedule: string | null,
  onChange: (schedule: string | null) => void,
) {
  // Decode ONCE per opened card (keyed on the card's value at mount). The
  // decoded parts seed the sub-field state; thereafter the sub-fields are the
  // source of truth and `schedule` follows them. Re-decoding on every keystroke
  // would fight the user (e.g. typing "9:5" in the time box mid-edit).
  const [parts, setParts] = useState(() => decodeSchedule(schedule));
  // `lastEmitted` holds the exact string WE last pushed up. The re-seed effect
  // uses it to distinguish "the parent echoed our own edit back" (skip — the
  // sub-fields already match) from "the schedule changed externally"
  // (re-decode — a fresh card, or a programmatic reset). Without this guard the
  // echo of our own edit re-decodes mid-edit and, for values that don't survive
  // a round-trip verbatim (e.g. a cleared count emitting `every 0m`), snaps the
  // field out from under the user.
  const lastEmitted = useRef<string | null>(schedule);
  useEffect(() => {
    if (schedule !== lastEmitted.current) {
      lastEmitted.current = schedule;
      setParts(decodeSchedule(schedule));
    }
  }, [schedule]);

  const push = (s: string | null) => {
    lastEmitted.current = s;
    onChange(s);
  };

  // Build the schedule string for the active mode from `p`, then push it up.
  const emit = (p: ScheduleParts) => {
    switch (p.mode) {
      case "manual":
        push(null);
        break;
      case "every":
        push(`every ${p.everyN || "0"}${p.everyUnit}`);
        break;
      case "daily":
        push(`daily ${p.dailyTime || "00:00"}`);
        break;
      case "weekly": {
        // Emit days in Sun→Sat order as the canonical token list the Rust
        // parser accepts. No selected day → emit a recognizable-but-invalid
        // string the validator flags, so Save stays gated rather than silently
        // dropping to a different mode.
        const tokens = [...p.weeklyDays]
          .sort((a, b) => a - b)
          .map((d) => WEEKDAY_TOKENS[d])
          .join(",");
        push(`weekly ${tokens || "none"} ${p.weeklyTime || "00:00"}`);
        break;
      }
      case "at":
        push(p.atLocal ? `at ${p.atLocal}` : null);
        break;
      case "raw":
        // Raw mode keeps the stored value; nothing to recompute here.
        break;
    }
  };

  /** Change the mode or a field, and the schedule with it. */
  const change = (next: Partial<ScheduleParts>) => {
    const merged = { ...parts, ...next };
    setParts(merged);
    emit(merged);
  };

  const setMode = (mode: ScheduleMode) => change({ mode });

  // Toggle one weekday in/out of the weekly selection.
  const toggleDay = (day: number) => {
    const has = parts.weeklyDays.includes(day);
    change({
      weeklyDays: has
        ? parts.weeklyDays.filter((d) => d !== day)
        : [...parts.weeklyDays, day].sort((a, b) => a - b),
    });
  };

  // Typed in raw mode. Pushed as ours so the re-seed effect doesn't yank the
  // user out of raw mode the instant they type a recognized form (e.g. "every
  // 30m"). The mode only changes on an explicit mode button click; raw stays
  // raw while hand-editing.
  const setRaw = (text: string) => push(text || null);

  return { parts, change, setMode, toggleDay, setRaw };
}
