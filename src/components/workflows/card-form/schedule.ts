/**
 * Schedule grammar the Rust scheduler accepts: `every <n>m` / `every <n>h`
 * (interval), `daily HH:MM` (clock time), `weekly <days> HH:MM` (selected
 * weekdays at a time, e.g. `weekly mon,wed,fri 09:00`), or
 * `at YYYY-MM-DDTHH:MM` (a one-shot at a specific local wall-clock time). Blank
 * = manual run only. The schedule picker emits these strings; its raw escape
 * hatch lets power users type them directly.
 */
export const SCHEDULE_HINT =
  "Use 'every 30m', 'every 2h', 'daily 09:00', 'weekly mon,fri 09:00', or 'at 2026-06-12T09:00'.";

/**
 * Lowercase 3-letter weekday tokens, indexed `0 = Sunday … 6 = Saturday` to
 * match the Rust scheduler's `tm_wday` bitmask (see `parse_weekday_mask` in
 * workflows.rs) AND JavaScript's `Date#getDay()`. The picker emits these
 * tokens; `nextFireFor` interprets them.
 */
export const WEEKDAY_TOKENS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** Short display labels for the day-of-week toggle buttons. */
export const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Soft warning shown — but NOT a save block — when an `at` datetime is in the
 * past. A past one-shot simply fires once on the next scheduler tick, which is
 * acceptable (the user may be backfilling a run); we surface it so a typo'd
 * year isn't silently swallowed.
 */
const PAST_AT_WARNING =
  "That date/time is in the past — the card will fire once on the next run.";

/** What is wrong with a schedule, or null when the scheduler accepts it. */
export function scheduleError(value: string): string | null {
  // Mirror Rust `parse_schedule` (workflows.rs) — it strips the
  // literal `every ` prefix THEN `trim()`s the remainder, so any extra
  // whitespace between `every` and the number is collapsed. The form
  // must match that tolerance to avoid blocking edits on legacy data.
  //
  // Restrict separators to ASCII whitespace ONLY (`[ \t]`) — JS `\s`
  // also matches NBSP, en/em spaces, line separators, and ideographic
  // space, all of which Rust's `strip_prefix("every ")` rejects.
  // Without this restriction a value pasted from a word processor
  // (smart-quote whitespace) saves cleanly through the form, the
  // scheduler reads it, returns `None`, and the card silently never
  // fires. Strict ASCII keeps the two parsers in lockstep.
  const v = value.trim().toLowerCase();
  if (v === "") return null;
  const every = v.match(/^every[ \t]+(\d+)[ \t]*([mh])$/);
  if (every) return Number(every[1]) > 0 ? null : SCHEDULE_HINT;
  const daily = v.match(/^daily[ \t]+(\d{1,2}):(\d{2})$/);
  if (daily) {
    const hh = Number(daily[1]);
    const mm = Number(daily[2]);
    return hh < 24 && mm < 60 ? null : SCHEDULE_HINT;
  }
  // Weekly `weekly <days> HH:MM`. Mirror the Rust parser (workflows.rs
  // `parse_schedule` weekly branch): it splits the day list from the time on
  // the LAST whitespace, requires at least one valid weekday token, and
  // range-checks the time. Tolerate the same trailing/extra comma the Rust
  // `parse_weekday_mask` tolerates so the form never blocks an edit the
  // scheduler would accept.
  const weekly = v.match(/^weekly[ \t]+(\S[^]*?)[ \t]+(\d{1,2}):(\d{2})$/);
  if (weekly) {
    const days = parseWeekdayList(weekly[1]);
    const hh = Number(weekly[2]);
    const mm = Number(weekly[3]);
    return days.length > 0 && hh < 24 && mm < 60 ? null : SCHEDULE_HINT;
  }
  // One-shot `at <iso-local>` — `at YYYY-MM-DDTHH:MM` with an optional
  // `:SS`. Matches what an HTML datetime-local input emits (the seconds
  // suffix appears when the input has `step` < 60). Validate the field
  // ranges here so a value pasted into the raw escape hatch can't smuggle
  // a `13`-month date past the form into the scheduler. A PAST datetime is
  // intentionally NOT an error (see `schedulePastWarning`) — it fires once.
  const at = matchAtSchedule(v);
  if (at) {
    const { month, day, hour, minute, second } = at;
    const inRange =
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour < 24 &&
      minute < 60 &&
      second < 60;
    return inRange ? null : SCHEDULE_HINT;
  }
  return SCHEDULE_HINT;
}

/**
 * Parse an `at YYYY-MM-DDTHH:MM(:SS)?` schedule into its numeric fields, or
 * `null` if the string isn't an `at` schedule at all. Shared by the validator
 * and the picker's round-trip parse so the two never drift. Case-insensitive
 * on the `at ` prefix to mirror the Rust parser's `to_lowercase()`.
 */
function matchAtSchedule(value: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** The raw `YYYY-MM-DDTHH:MM(:SS)?` body (original case), for the input. */
  iso: string;
} | null {
  const m = value
    .trim()
    .match(/^at[ \t]+(\d{4})-(\d{2})-(\d{2})t(\d{2}):(\d{2})(?::(\d{2}))?$/i);
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: m[6] ? Number(m[6]) : 0,
    // Preserve the original (uppercase `T`) body so the datetime-local input
    // gets a value it accepts verbatim.
    iso: value.trim().slice(value.trim().indexOf(" ") + 1),
  };
}

/**
 * Soft (non-blocking) warning for a well-formed but PAST `at` datetime. Returns
 * null for every other schedule kind and for future/now datetimes. Compared in
 * local time because the picker collects local wall-clock and the scheduler
 * interprets `at` as a local time.
 */
export function schedulePastWarning(value: string): string | null {
  const at = matchAtSchedule(value);
  if (!at) return null;
  // Construct a LOCAL Date from the parsed parts (month is 0-based in JS).
  const dt = new Date(
    at.year,
    at.month - 1,
    at.day,
    at.hour,
    at.minute,
    at.second,
  );
  if (Number.isNaN(dt.getTime())) return null;
  // From the moment itself on, where `nextFireFor` stops naming it.
  return dt.getTime() <= Date.now() ? PAST_AT_WARNING : null;
}

/**
 * Parse a comma-separated weekday list (the day field of a `weekly` schedule)
 * into the sorted, de-duplicated set of day indices (`0 = Sunday`). Mirrors the
 * Rust `parse_weekday_mask`: case-insensitive, whitespace-tolerant, ignores
 * empty tokens (so a trailing comma is fine), and an unknown token poisons the
 * whole list (returns `[]`) so the form/scheduler agree it never fires.
 */
function parseWeekdayList(list: string): number[] {
  const set = new Set<number>();
  for (const rawTok of list.split(",")) {
    const tok = rawTok.trim().toLowerCase();
    if (tok === "") continue;
    const idx = WEEKDAY_TOKENS.indexOf(tok);
    if (idx < 0) return []; // unknown day → poison the whole list
    set.add(idx);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Compute the next local wall-clock fire time for a schedule string, or `null`
 * when there is no upcoming fire (manual, a past one-shot, an unparseable
 * string, or a weekly with no days). Pure date math in the browser's local
 * timezone — the same wall clock the Rust scheduler uses for daily/weekly — so
 * the picker can show "next: <time>" without a round-trip. `now` is injected for
 * testability; defaults to the current instant.
 *
 * NOTE: this answers "when is the next scheduled instant", NOT "when will it
 * next actually run given the dedup state" — and (like the in-app scheduler) it
 * only fires while Froglips is open, surfaced separately in the picker.
 */
export function nextFireFor(schedule: string | null, now: Date = new Date()): Date | null {
  if (!schedule) return null;
  const v = schedule.trim().toLowerCase();
  if (v === "") return null;

  const every = v.match(/^every[ \t]+(\d+)[ \t]*([mh])$/);
  if (every) {
    const n = Number(every[1]);
    if (!(n > 0)) return null;
    const unitMs = every[2] === "h" ? 3_600_000 : 60_000;
    // The scheduler seeds last_fired=now on first sight, so the soonest an
    // interval card fires is one full window from now.
    return new Date(now.getTime() + n * unitMs);
  }

  const daily = v.match(/^daily[ \t]+(\d{1,2}):(\d{2})$/);
  if (daily) {
    const hh = Number(daily[1]);
    const mm = Number(daily[2]);
    if (hh >= 24 || mm >= 60) return null;
    const target = new Date(now);
    target.setHours(hh, mm, 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return target;
  }

  const weekly = v.match(/^weekly[ \t]+(\S[^]*?)[ \t]+(\d{1,2}):(\d{2})$/);
  if (weekly) {
    const days = parseWeekdayList(weekly[1]);
    const hh = Number(weekly[2]);
    const mm = Number(weekly[3]);
    if (days.length === 0 || hh >= 24 || mm >= 60) return null;
    // Scan today + the next 7 days for the soonest selected weekday whose
    // target time is still in the future.
    for (let ahead = 0; ahead <= 7; ahead++) {
      const candidate = new Date(now);
      candidate.setDate(candidate.getDate() + ahead);
      if (!days.includes(candidate.getDay())) continue;
      candidate.setHours(hh, mm, 0, 0);
      if (candidate.getTime() > now.getTime()) return candidate;
    }
    return null;
  }

  const at = matchAtSchedule(v);
  if (at) {
    const dt = new Date(at.year, at.month - 1, at.day, at.hour, at.minute, at.second);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.getTime() > now.getTime() ? dt : null;
  }
  return null;
}

/** The mode the friendly schedule picker is in. `raw` is the escape hatch. */
export type ScheduleMode = "manual" | "every" | "daily" | "weekly" | "at" | "raw";

/** What the picker's fields hold. */
export interface ScheduleParts {
  mode: ScheduleMode;
  everyN: string;
  everyUnit: "m" | "h";
  dailyTime: string;
  /** weekly: selected day indices (0 = Sunday). */
  weeklyDays: number[];
  /** weekly: time-of-day (shares the daily `HH:MM` shape). */
  weeklyTime: string;
  atLocal: string;
}

/**
 * Decode a stored schedule string into the picker's `(mode, parts)` so opening
 * the form lands on the right control with the existing values pre-filled. An
 * unrecognized-but-nonblank string (e.g. a legacy format, or one a power user
 * typed) drops to the `raw` escape hatch so it round-trips untouched instead of
 * being silently rewritten.
 */
export function decodeSchedule(schedule: string | null): ScheduleParts {
  const fallback = {
    mode: "manual" as ScheduleMode,
    everyN: "30",
    everyUnit: "m" as "m" | "h",
    dailyTime: "09:00",
    weeklyDays: [1, 2, 3, 4, 5], // default Mon–Fri
    weeklyTime: "09:00",
    atLocal: "",
  };
  if (!schedule || schedule.trim() === "") return fallback;
  const v = schedule.trim();
  const every = v.toLowerCase().match(/^every[ \t]+(\d+)[ \t]*([mh])$/);
  if (every) {
    return {
      ...fallback,
      mode: "every",
      everyN: every[1],
      everyUnit: every[2] as "m" | "h",
    };
  }
  const daily = v.toLowerCase().match(/^daily[ \t]+(\d{1,2}):(\d{2})$/);
  if (daily) {
    const hh = daily[1].padStart(2, "0");
    return { ...fallback, mode: "daily", dailyTime: `${hh}:${daily[2]}` };
  }
  const weekly = v.toLowerCase().match(/^weekly[ \t]+(\S[^]*?)[ \t]+(\d{1,2}):(\d{2})$/);
  if (weekly) {
    const days = parseWeekdayList(weekly[1]);
    if (days.length > 0) {
      const hh = weekly[2].padStart(2, "0");
      return {
        ...fallback,
        mode: "weekly",
        weeklyDays: days,
        weeklyTime: `${hh}:${weekly[3]}`,
      };
    }
    // Recognized prefix but no valid days → fall through to the raw escape hatch
    // so the user's exact (broken) string round-trips for hand-editing.
    return { ...fallback, mode: "raw" };
  }
  const at = matchAtSchedule(v);
  if (at) {
    // datetime-local wants `YYYY-MM-DDTHH:MM` (no seconds) for its value; drop
    // any `:SS` so the input shows the value rather than rendering blank.
    const noSecs = at.iso.replace(/(T\d{2}:\d{2}):\d{2}$/i, "$1");
    return { ...fallback, mode: "at", atLocal: noSecs };
  }
  // Nonblank but unrecognized → keep it in the raw box untouched.
  return { ...fallback, mode: "raw" };
}
