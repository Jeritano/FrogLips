import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUnmountOnly } from "../../hooks/useUnmountOnly";
import { X } from "lucide-react";
import type {
  ModelEntry,
  WorkflowCard,
  WorkflowNodeConfig,
  WorkflowNodeType,
  WorkflowRoute,
} from "../../types";
import { WORKFLOW_CARD_COLORS, WORKFLOW_NODE_TYPES } from "../../types";
import { loadAllPresets } from "../../lib/agent-presets";
import { useModalA11y } from "../../lib/use-modal-a11y";
import { generateAgentName } from "../../lib/agent-name";
import { api, type WorkspaceStatus } from "../../lib/tauri-api";
import {
  hasLineBreak,
  oneLineVerifyCommand,
  verifyCommandProblem,
  visibleCommandText,
} from "../../lib/workflow/command-text";
import { OUTLIVES_RUN_TOOLS } from "../../lib/agent-loop/dispatch";
import { approvedHere, CardApprovals, ReviewBanner } from "./CardSafety";
import { countHiddenChars, stripHiddenChars } from "../../lib/hidden-text";
import { VisibleText } from "../VisibleText";
import {
  applyMasterToggle,
  defaultCollapsed,
  loadCollapseState,
  masterStateOf,
  resolveToolGroups,
  saveCollapseState,
  type CollapseMap,
} from "./tool-categories";
import { isBackdropClick } from "../../lib/backdrop";

/** Origin rect the card flies in from / back to (the deck or a placed node). */
export interface FormOrigin {
  x: number;
  y: number;
  w: number;
  h: number;
}

const NO_CARDS: readonly WorkflowCard[] = [];

interface Props {
  card: WorkflowCard;
  /** Cards that run before this one. Their output can carry local data here. */
  upstream?: readonly WorkflowCard[];
  /** The live agent workspace; undefined = not known yet. */
  workspace?: WorkspaceStatus;
  origin: FormOrigin | null;
  /**
   * True when the form is creating a brand-new card. On save the card
   * materializes on the canvas (not in the deck), so the form fades out in
   * place instead of flying back to the deck origin.
   */
  isNew: boolean;
  onSave: (card: WorkflowCard) => void;
  onClose: () => void;
  /**
   * "Test this card" dry-run. Runs the CURRENT draft in isolation against
   * `sampleInput` (seeded as the upstream handoff), streaming output through
   * `onDelta` and resolving with the final text. Throws on failure. `signal`
   * lets the form cancel an in-flight test. Optional so the form still renders
   * in contexts that don't wire a runner.
   */
  onTest?: (
    card: WorkflowCard,
    sampleInput: string,
    onDelta: (text: string) => void,
    signal: AbortSignal,
  ) => Promise<string>;
}

/**
 * Curated picker — the SAFE-to-pick tool ids surfaced as checkboxes. NOT
 * every tool the runner can dispatch (see `agent-loop/tools.ts` for the
 * full list); the picker intentionally omits irreversible / destructive
 * tools (delete_path, kill_process, agent_undo) and out-of-process glue
 * (spawn_subagent, await_subagents, mcp__*) so the UI can't accidentally
 * grant a card high-blast-radius capability with a single click.
 *
 * Important: `draft.tools` may contain entries OUTSIDE this list (set via
 * direct DB edit, migrated from a future schema, etc.). The save path
 * MUST preserve those — see `toggleTool` and the picker's `ALL_TOOLS`
 * iteration below. Wiping unknown entries would silently downgrade a
 * card's permissions.
 */
const ALL_TOOLS = [
  // Filesystem read
  "read_file",
  "list_dir",
  "search_files",
  "file_exists",
  // Filesystem mutate
  "edit_file",
  "multi_edit",
  "write_file",
  "make_dir",
  "move_path",
  "copy_path",
  // Diff / hash inspection
  "diff_files",
  "hash_file",
  // Shell + automation
  "run_shell",
  "run_code",
  "applescript_run",
  "open_app",
  "open_result",
  "show_notification",
  // Git
  "git_status",
  "git_diff",
  "git_log",
  "git_show",
  "git_branches",
  "git_commit",
  // Knowledge / project search
  "find_definition",
  "find_references",
  "format_code",
  "search_project_knowledge",
  "calculate",
  // Long-term semantic memory
  "recall_memory",
  "remember",
  // PDF / web
  "read_pdf",
  "web_fetch",
  "web_search",
  "http_request",
  // UI / clipboard
  "screenshot",
  "clipboard_get",
  "clipboard_set",
  // Process inspection (kill_process intentionally omitted)
  "list_processes",
  // Filesystem watch
  "watch_path",
  "poll_watch",
  "stop_watch",
  "list_watches",
  // Image gen
  // Task management
  "task_create",
  "task_status",
  "task_list",
  // Interaction
  "ask_user",
  // Procedural memory (workflow skills) — saved sequences of tool calls
  // that future runs can replay by name.
  "workflow_save_skill",
  "workflow_list_skills",
  "workflow_get_skill",
  "workflow_invoke_skill",
  "workflow_delete_skill",
  // Claude Skills (imported Anthropic SKILL.md packages) — list/load the
  // user's imported skill library. Useful in workflow agents that want
  // to mount domain knowledge on demand instead of carrying the body in
  // the card's system prompt.
  "list_claude_skills",
  "load_claude_skill",
];

/**
 * Schedule grammar the Rust scheduler accepts: `every <n>m` / `every <n>h`
 * (interval), `daily HH:MM` (clock time), `weekly <days> HH:MM` (selected
 * weekdays at a time, e.g. `weekly mon,wed,fri 09:00`), or
 * `at YYYY-MM-DDTHH:MM` (a one-shot at a specific local wall-clock time). Blank
 * = manual run only. The friendly picker below emits these strings; the raw
 * escape hatch lets power users type them directly.
 */
const HINT =
  "Use 'every 30m', 'every 2h', 'daily 09:00', 'weekly mon,fri 09:00', or 'at 2026-06-12T09:00'.";

/**
 * Lowercase 3-letter weekday tokens, indexed `0 = Sunday … 6 = Saturday` to
 * match the Rust scheduler's `tm_wday` bitmask (see `parse_weekday_mask` in
 * workflows.rs) AND JavaScript's `Date#getDay()`. The picker emits these
 * tokens; `nextFireFor` interprets them.
 */
const WEEKDAY_TOKENS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** Short display labels for the day-of-week toggle buttons. */
const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Soft warning shown — but NOT a save block — when an `at` datetime is in the
 * past. A past one-shot simply fires once on the next scheduler tick, which is
 * acceptable (the user may be backfilling a run); we surface it so a typo'd
 * year isn't silently swallowed.
 */
const PAST_AT_WARNING =
  "That date/time is in the past — the card will fire once on the next run.";

/**
 * Look up a model's backend by id. Used by the Model dropdown when the card's
 * `backend` field is null but the model still happens to be in the installed
 * list — picking the model alone should imply its backend rather than leaving
 * `backend` null and letting the runner guess (the old behaviour would route
 * an MLX-only model to Ollama and "model not found"). Returns null if the
 * model isn't installed locally (e.g. a `*:cloud` Ollama tag or a model the
 * user typed via DB edit).
 */
function findModelBackend(models: ModelEntry[], id: string): string | null {
  const hit = models.find((m) => m.id === id);
  return hit ? hit.backend : null;
}

function scheduleError(value: string): string | null {
  // Mirror Rust `parse_schedule` (workflows.rs:423) — it strips the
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
  if (every) return Number(every[1]) > 0 ? null : HINT;
  const daily = v.match(/^daily[ \t]+(\d{1,2}):(\d{2})$/);
  if (daily) {
    const hh = Number(daily[1]);
    const mm = Number(daily[2]);
    return hh < 24 && mm < 60 ? null : HINT;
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
    return days.length > 0 && hh < 24 && mm < 60 ? null : HINT;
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
    return inRange ? null : HINT;
  }
  return HINT;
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
function schedulePastWarning(value: string): string | null {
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
  return dt.getTime() < Date.now() ? PAST_AT_WARNING : null;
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
function nextFireFor(schedule: string | null, now: Date = new Date()): Date | null {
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
type ScheduleMode = "manual" | "every" | "daily" | "weekly" | "at" | "raw";

/**
 * Decode a stored schedule string into the picker's `(mode, parts)` so opening
 * the form lands on the right control with the existing values pre-filled. An
 * unrecognized-but-nonblank string (e.g. a legacy format, or one a power user
 * typed) drops to the `raw` escape hatch so it round-trips untouched instead of
 * being silently rewritten.
 */
function decodeSchedule(schedule: string | null): {
  mode: ScheduleMode;
  everyN: string;
  everyUnit: "m" | "h";
  dailyTime: string;
  /** weekly: selected day indices (0 = Sunday). */
  weeklyDays: number[];
  /** weekly: time-of-day (shares the daily `HH:MM` shape). */
  weeklyTime: string;
  atLocal: string;
} {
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

/**
 * Centered card-shaped form for creating or editing one agent card. It flies
 * in from `origin` (the deck or the placed node) on open and flies back on
 * save/cancel. The `--wf-fly-*` custom properties drive the fly transform;
 * all motion is gated by the global prefers-reduced-motion rule.
 */
export function CardForm({
  card,
  upstream = NO_CARDS,
  workspace,
  origin,
  isNew,
  onSave,
  onClose,
  onTest,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // `loadAllPresets()` reads localStorage + JSON.parses + validates the custom
  // preset blob — pure I/O that doesn't change while the form is open. Compute
  // it once on mount instead of on every keystroke-driven re-render.
  const presets = useMemo(() => loadAllPresets(), []);
  const [draft, setDraft] = useState<WorkflowCard>(card);
  // `entered` flips on after first paint so the CSS transition runs from the
  // origin transform to the resting (centered) state.
  const [entered, setEntered] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // A second click while the card animates out must not save it twice.
  const leavingRef = useRef(false);
  // A new card fades out in place on save (it lands on the canvas, not the
  // deck); cancel and edit-mode still fly back to the origin rect.
  const [fadeOut, setFadeOut] = useState(false);
  // Installed local models for the Model dropdown — blank = system default.
  const [models, setModels] = useState<ModelEntry[]>([]);
  // Loading state for the model dropdown. `null` = settled; string = error.
  // Without this, a slow / failed `listAllModels` shows an empty dropdown with
  // no signal whether models are loading, missing, or the call simply failed.
  const [modelsState, setModelsState] = useState<"loading" | "ok" | "error">(
    "loading",
  );

  useModalA11y({ open: true, onClose, containerRef: ref });
  // Re-seed the draft only when the form opens on a DIFFERENT card. Without
  // this guard, the parent re-emitting the same `card` (a new object identity
  // after any sibling state change) wipes in-flight edits the user has typed
  // into the form. Comparing by id is enough: the form is keyed to one card.
  useEffect(() => {
    setDraft((d) => (d.id === card.id ? d : card));
  }, [card]);

  useEffect(() => {
    let cancelled = false;
    setModelsState("loading");
    api
      .listAllModels()
      .then((m) => {
        if (cancelled) return;
        setModels([...m.mlx, ...m.ollama]);
        setModelsState("ok");
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setModelsState("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-heal: once the installed-models list lands, if the draft has a model
  // pinned but no backend (legacy cards, pre-fix data), look up the model's
  // backend and copy it onto the draft. Without this, opening + saving an
  // existing card keeps `backend=null`, which forces the runner to fall back
  // to the default backend at run time — fine for Ollama, broken for MLX.
  // The dropdown's `onChange` already does this for fresh picks; this covers
  // the "saved a long time ago, never re-picked" case.
  useEffect(() => {
    if (modelsState !== "ok") return;
    if (!draft.model || draft.backend) return;
    const inferred = findModelBackend(models, draft.model);
    if (inferred) {
      setDraft((d) =>
        d.model && !d.backend ? { ...d, backend: inferred } : d,
      );
    }
  }, [modelsState, models, draft.model, draft.backend]);

  useEffect(() => {
    const id = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const schedErr = scheduleError(draft.schedule ?? "");
  // Only a critic runs its verify command; it must be one line of visible text.
  const cmdErr =
    draft.nodeType === "critic"
      ? verifyCommandProblem(draft.nodeConfig?.verifyCmd?.trim())
      : null;
  const saveErr = schedErr ?? cmdErr;
  // Soft, non-blocking notice for a past one-shot `at` datetime — surfaced as a
  // hint, not the `wf-field-error` (which gates Save). A past one-shot just
  // fires once on the next scheduler tick.
  const schedWarn =
    schedErr == null ? schedulePastWarning(draft.schedule ?? "") : null;

  // `set` is stable (uses the functional setState form) so the children that
  // receive a `set`-derived callback below can be memoized without a new
  // closure on every render.
  const set = useCallback(
    <K extends keyof WorkflowCard>(key: K, value: WorkflowCard[K]) => {
      setDraft((d) => ({ ...d, [key]: value }));
    },
    [],
  );

  // Merge one key into the (possibly null) nodeConfig. The Advanced section
  // below writes through here so values set in the per-node-type
  // NodeConfigEditor survive alongside the universal fields.
  function patchCfg(p: Partial<WorkflowNodeConfig>) {
    setDraft((d) => ({ ...d, nodeConfig: { ...(d.nodeConfig ?? {}), ...p } }));
  }

  const toggleTool = useCallback((tool: string) => {
    setDraft((d) => ({
      ...d,
      tools: d.tools.includes(tool)
        ? d.tools.filter((t) => t !== tool)
        : [...d.tools, tool],
    }));
  }, []);

  // Stable per-field setters for the memoized sub-sections. The tool grid and
  // schedule picker are the heaviest children; giving them constant callback
  // identities lets their `memo` wrappers skip re-render on unrelated keystrokes
  // (typing in another field no longer repaints either block).
  const setTools = useCallback((next: string[]) => set("tools", next), [set]);
  // Setting a schedule, like turning on auto-approve, approves the card for the
  // folder that is open now.
  const setSchedule = useCallback(
    (s: string | null) =>
      setDraft((d) => {
        if ((d.schedule ?? null) === s) return d;
        const next = { ...d, schedule: s };
        return s ? approvedHere(next, workspace) : next;
      }),
    [workspace],
  );
  const setUnattended = (on: boolean) =>
    setDraft((d) => {
      const next = { ...d, unattended: on };
      return on ? approvedHere(next, workspace) : next;
    });
  const patchDraft = (patch: Partial<WorkflowCard>) =>
    setDraft((d) => ({ ...d, ...patch }));

  // Animate the card out, then run the callback once the transition ends.
  // `mode` "fly" returns it to the origin rect; "fade" dissolves it in place.
  // Falls through immediately under reduced motion (the transition is zeroed
  // there, so `transitionend` may not fire).
  function exit(then: () => void, mode: "fly" | "fade" = "fly") {
    const node = cardRef.current;
    const reduce = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (!node || reduce) {
      then();
      return;
    }
    if (leavingRef.current) return;
    leavingRef.current = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      then();
    };
    node.addEventListener("transitionend", finish, { once: true });
    setTimeout(finish, 400);
    if (mode === "fade") setFadeOut(true);
    else setLeaving(true);
  }

  function handleSave() {
    if (saveErr != null) return;
    // New card materializes on the canvas: fade out in place so the motion
    // never implies the card went back into the deck.
    exit(() => onSave(draft), isNew ? "fade" : "fly");
  }

  function handleCancel() {
    exit(onClose, "fly");
  }

  // Translate from card-center to origin-center; scale down to origin size.
  const flyStyle: React.CSSProperties = origin
    ? {
        ["--wf-fly-x" as string]: `${origin.x + origin.w / 2}px`,
        ["--wf-fly-y" as string]: `${origin.y + origin.h / 2}px`,
        ["--wf-fly-scale" as string]: String(Math.max(origin.w / 420, 0.12)),
      }
    : {};

  const stateClass = fadeOut
    ? "is-leaving-fade"
    : leaving
      ? "is-leaving"
      : entered
        ? "is-entered"
        : "is-entering";

  return (
    <div
      className="wf-form-overlay"
      onClick={(e) => {
        if (isBackdropClick(e)) handleCancel();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Agent card"
    >
      <div
        className={`wf-form-card ${stateClass}`}
        ref={cardRef}
        style={flyStyle}
        data-testid="wf-card-form"
      >
        <div className="wf-form-inner" ref={ref}>
          <div className="wf-form-head">
            <span className="wf-form-title">
              {card.placed ? "Edit agent" : "New agent"}
            </span>
            <button
              type="button"
              className="wf-form-close"
              onClick={handleCancel}
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>
          <div className="wf-form-body">
            {draft.needsReview === true && (
              <ReviewBanner
                card={draft}
                presets={presets}
                upstream={upstream}
                workspace={workspace}
                onChange={patchDraft}
              />
            )}
            <label className="wf-field">
              <span>Agent name</span>
              <div className="wf-name-row">
                <input
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="Agent name"
                />
                <button
                  type="button"
                  className="wf-reroll"
                  onClick={() => set("name", generateAgentName())}
                  title="Reroll name"
                  aria-label="Reroll name"
                >
                  🎲
                </button>
              </div>
            </label>
            <label className="wf-field">
              <span>Role</span>
              <select
                value={draft.preset}
                onChange={(e) => set("preset", e.target.value)}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="wf-field">
              <span>Node type</span>
              <select
                value={draft.nodeType ?? "agent"}
                onChange={(e) =>
                  set("nodeType", e.target.value as WorkflowNodeType)
                }
              >
                {WORKFLOW_NODE_TYPES.map((nt) => (
                  <option key={nt.value} value={nt.value}>
                    {nt.label}
                  </option>
                ))}
              </select>
              <small className="wf-field-hint">
                {
                  WORKFLOW_NODE_TYPES.find(
                    (nt) => nt.value === (draft.nodeType ?? "agent"),
                  )?.blurb
                }
              </small>
            </label>
            {draft.nodeType && draft.nodeType !== "agent" && (
              <NodeConfigEditor
                nodeType={draft.nodeType}
                config={draft.nodeConfig ?? {}}
                models={models}
                presets={presets}
                onChange={(cfg) => set("nodeConfig", cfg)}
              />
            )}
            <label className="wf-field">
              <span>Model</span>
              <select
                // Option values are encoded as `${backend}::${id}` so picking a
                // model also pins its backend in one step. Previously the
                // dropdown only saved `id`, leaving `card.backend` untouched —
                // a card switched from an Ollama model to an MLX model kept
                // backend=ollama and the run would hit "model not found" on
                // the wrong daemon. The `::` separator avoids the `:` used
                // inside Ollama tag suffixes (e.g. `model:q4_K`, `model:cloud`).
                value={
                  draft.model
                    ? `${draft.backend ?? findModelBackend(models, draft.model) ?? ""}::${draft.model}`
                    : ""
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "") {
                    // "System default" — clear both pins; runtime falls back.
                    setDraft((d) => ({ ...d, model: null, backend: null }));
                    return;
                  }
                  const sep = v.indexOf("::");
                  if (sep < 0) {
                    // Defensive: a malformed value shouldn't corrupt draft. Just
                    // accept it as a model id and leave backend untouched.
                    set("model", v);
                    return;
                  }
                  const backend = v.slice(0, sep) || null;
                  const id = v.slice(sep + 2);
                  setDraft((d) => ({ ...d, model: id, backend }));
                }}
                disabled={modelsState === "loading"}
              >
                <option value="">
                  {modelsState === "loading"
                    ? "Loading models…"
                    : modelsState === "error"
                      ? "System default (model list failed to load)"
                      : "System default"}
                </option>
                {models.map((m) => (
                  <option
                    key={`${m.backend}::${m.id}`}
                    value={`${m.backend}::${m.id}`}
                  >
                    {m.id} ({m.backend})
                  </option>
                ))}
                {/* Keep a pinned model selectable even if it's no longer in
                    the installed list (e.g. a `*:cloud` tag, an MLX model
                    that was deleted, or a Novita-only model on a feature
                    branch). Encode with the card's existing backend so save
                    is non-destructive. */}
                {draft.model && !models.some((m) => m.id === draft.model) && (
                  <option value={`${draft.backend ?? ""}::${draft.model}`}>
                    {draft.model}
                    {draft.backend ? ` (${draft.backend})` : " (pinned)"}
                  </option>
                )}
              </select>
              {modelsState === "error" && (
                <small
                  className="wf-field-hint"
                  style={{ color: "var(--danger, #d33)" }}
                >
                  Could not load the installed-models list. Check that Ollama is
                  running and MLX is set up, then reopen this dialog.
                </small>
              )}
            </label>
            {/* System prompt + Instructions are collapsible to tame the
                form's vertical sprawl. `<details>` is native + a11y-free.
                System prompt starts COLLAPSED (optional override most
                cards leave blank); Instructions starts OPEN (the primary
                field). A "• set" hint on the summary shows when a
                collapsed System prompt actually carries content so it's
                not silently hidden. */}
            <details className="wf-field wf-collapse">
              <summary className="wf-collapse-summary">
                <span>System prompt (optional)</span>
                {(draft.systemPrompt ?? "").trim() !== "" && (
                  <span
                    className="wf-collapse-badge"
                    title="This card has a custom system prompt"
                  >
                    • set
                  </span>
                )}
              </summary>
              <div className="wf-collapse-body">
                <textarea
                  value={draft.systemPrompt ?? ""}
                  onChange={(e) =>
                    set(
                      "systemPrompt",
                      e.target.value === "" ? null : e.target.value,
                    )
                  }
                  rows={3}
                  placeholder="Persona, constraints, output format. Leave blank to inherit from Role."
                  maxLength={16_384}
                />
                <small className="wf-field-hint">
                  Overrides the Role's system prompt for THIS card only. Use it
                  to give one agent a different persona, output format, or hard
                  constraints without making a new Role. Blank = use the Role's
                  default.
                </small>
                <HiddenCharsNote
                  text={draft.systemPrompt}
                  onRemove={(clean) => set("systemPrompt", clean === "" ? null : clean)}
                />
              </div>
            </details>
            <details className="wf-field wf-collapse" open>
              <summary className="wf-collapse-summary">
                <span>Instructions</span>
              </summary>
              <div className="wf-collapse-body">
                <textarea
                  value={draft.prompt}
                  onChange={(e) => set("prompt", e.target.value)}
                  rows={4}
                  placeholder="What should this agent do? (sent as the user message)"
                />
                <HiddenCharsNote
                  text={draft.prompt}
                  onRemove={(clean) => set("prompt", clean)}
                />
              </div>
            </details>
            {/* Card color theme — colour-code agents on a busy canvas. */}
            <div className="wf-field">
              <span>Card color</span>
              <div
                className="wf-color-row"
                role="radiogroup"
                aria-label="Card accent color"
              >
                {WORKFLOW_CARD_COLORS.map((c) => {
                  const selected = (draft.color ?? null) === c.value;
                  return (
                    <button
                      key={c.name}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`wf-color-swatch${selected ? " selected" : ""}${c.value === null ? " wf-color-default" : ""}`}
                      style={c.value ? { background: c.value } : undefined}
                      title={c.name}
                      aria-label={c.name}
                      onClick={() => set("color", c.value)}
                    />
                  );
                })}
              </div>
            </div>
            <SchedulePicker
              schedule={draft.schedule ?? null}
              error={schedErr}
              warning={schedWarn}
              onChange={setSchedule}
            />
            {draft.schedule && draft.unattended === true && (
              <p className="wf-field-hint wf-sched-warn">
                Scheduled with auto-approve: when it fires, this card runs its
                tools without you, shell commands and MCP tools included.
              </p>
            )}
            <label className="wf-field wf-field-check">
              <input
                type="checkbox"
                checked={draft.unattended === true}
                onChange={(e) => setUnattended(e.target.checked)}
              />
              <span>Auto-approve this agent's tool calls.</span>
            </label>
            <p className="wf-field-hint" style={{ marginTop: "-4px" }}>
              When checked, this agent runs its tool calls without asking, in
              manual and scheduled runs, inside the folder you approve it for.
              Irreversible tools such as <code>delete_path</code> stay refused,
              and so do calls the risk check marks destructive or piped from
              the network (MCP tools aside). That check knows only some
              patterns, so other commands and code the card&apos;s tools
              allow, file deletes included, run without asking. The tools
              that keep something after the run, saving a memory
              (<code>remember</code>), setting the clipboard
              (<code>clipboard_set</code>), showing you a result
              (<code>open_result</code>), saving or deleting a skill and
              saving a Flow (<code>create_flow</code>), ask you about every
              call in a run you start, checked or not, and are refused in
              scheduled runs. Unchecked: a run you start asks you once,
              before it begins, to allow the other tools that need approval
              for that run; scheduled runs refuse them.
            </p>
            {draft.needsReview !== true && (
              <CardApprovals
                card={draft}
                presets={presets}
                upstream={upstream}
                workspace={workspace}
                onChange={patchDraft}
              />
            )}
            {/* Phase 1.3 — per-card model params. Three optional inputs;
                blank = backend default. Kept in a single row so the form
                doesn't sprawl. */}
            <div
              className="wf-field"
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr",
                gap: 8,
              }}
            >
              <label>
                <span>Temperature (0–2)</span>
                <input
                  type="number"
                  step="0.1"
                  min={0}
                  max={2}
                  placeholder="default"
                  value={draft.params?.temperature ?? ""}
                  onChange={(e) => {
                    const v =
                      e.target.value === "" ? null : Number(e.target.value);
                    // Clamp on write — the HTML min/max are advisory for typed
                    // input, so an out-of-range value would otherwise persist
                    // and run live this session (it only self-heals on reload).
                    set("params", {
                      ...(draft.params ?? {}),
                      temperature: Number.isFinite(v)
                        ? Math.min(2, Math.max(0, v as number))
                        : null,
                    });
                  }}
                />
              </label>
              <label>
                <span>Top-p (0–1)</span>
                <input
                  type="number"
                  step="0.05"
                  min={0}
                  max={1}
                  placeholder="default"
                  value={draft.params?.top_p ?? ""}
                  onChange={(e) => {
                    const v =
                      e.target.value === "" ? null : Number(e.target.value);
                    set("params", {
                      ...(draft.params ?? {}),
                      top_p: Number.isFinite(v)
                        ? Math.min(1, Math.max(0, v as number))
                        : null,
                    });
                  }}
                />
              </label>
              <label>
                <span>Max tokens</span>
                <input
                  type="number"
                  step="64"
                  min={1}
                  placeholder="default"
                  value={draft.params?.max_tokens ?? ""}
                  onChange={(e) => {
                    const v =
                      e.target.value === "" ? null : Number(e.target.value);
                    set("params", {
                      ...(draft.params ?? {}),
                      max_tokens:
                        Number.isFinite(v) && v! > 0
                          ? Math.min(131072, Math.floor(v!))
                          : null,
                    });
                  }}
                />
              </label>
            </div>
            {/* Phase 1.6 — retry policy. Two inputs; max=0 (default)
                disables retries. */}
            <div
              className="wf-field"
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
              }}
            >
              <label>
                <span>Retry on error (0–5)</span>
                <input
                  type="number"
                  step="1"
                  min={0}
                  max={5}
                  placeholder="0 (no retry)"
                  value={draft.retry?.max ?? ""}
                  onChange={(e) => {
                    const v =
                      e.target.value === ""
                        ? 0
                        : Math.max(
                            0,
                            Math.min(
                              5,
                              Math.floor(Number(e.target.value) || 0),
                            ),
                          );
                    if (v === 0) {
                      set("retry", null);
                    } else {
                      set("retry", {
                        max: v,
                        backoff_ms: draft.retry?.backoff_ms ?? 1000,
                      });
                    }
                  }}
                />
              </label>
              <label>
                <span>Backoff ms</span>
                <input
                  type="number"
                  step="100"
                  min={0}
                  max={60000}
                  placeholder="1000"
                  value={draft.retry?.backoff_ms ?? ""}
                  disabled={!draft.retry || draft.retry.max === 0}
                  onChange={(e) => {
                    const v =
                      e.target.value === ""
                        ? 1000
                        : Math.max(
                            0,
                            Math.min(
                              60_000,
                              Math.floor(Number(e.target.value) || 0),
                            ),
                          );
                    if (draft.retry && draft.retry.max > 0) {
                      set("retry", { ...draft.retry, backoff_ms: v });
                    }
                  }}
                />
              </label>
            </div>
            {/* Flows Wave 1 — advanced: gate/halt + universal budget
                ceilings. Applies to EVERY node type (the runner enforces
                both regardless of nodeType); collapsed by default with a
                "• set" badge so configured cards aren't silently hidden.
                The budget pair is omitted for the Budget node, whose
                Orchestration settings already expose the same fields. */}
            <details className="wf-field wf-collapse">
              <summary className="wf-collapse-summary">
                <span>Advanced (halt gate · budget)</span>
                {(draft.nodeConfig?.haltWhen != null ||
                  draft.nodeConfig?.confirmBeforeNext != null ||
                  draft.nodeConfig?.maxTokens != null ||
                  draft.nodeConfig?.maxMs != null) && (
                  <span
                    className="wf-collapse-badge"
                    title="This card has advanced settings"
                  >
                    • set
                  </span>
                )}
              </summary>
              <div
                className="wf-collapse-body"
                style={{ display: "grid", gap: 10 }}
              >
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: 8,
                  }}
                >
                  <label>
                    <span>Halt when key</span>
                    <input
                      placeholder="scratchpad key"
                      value={draft.nodeConfig?.haltWhen?.key ?? ""}
                      onChange={(e) => {
                        const key = e.target.value;
                        patchCfg({
                          haltWhen: key
                            ? {
                                key,
                                equals:
                                  draft.nodeConfig?.haltWhen?.equals ?? "",
                              }
                            : null,
                        });
                      }}
                    />
                  </label>
                  <label>
                    <span>equals value</span>
                    <input
                      placeholder="e.g. done"
                      value={draft.nodeConfig?.haltWhen?.equals ?? ""}
                      disabled={!draft.nodeConfig?.haltWhen?.key}
                      onChange={(e) => {
                        const key = draft.nodeConfig?.haltWhen?.key;
                        if (key)
                          patchCfg({
                            haltWhen: { key, equals: e.target.value },
                          });
                      }}
                    />
                  </label>
                </div>
                <small className="wf-field-hint">
                  After this card finishes, the flow stops cleanly when the
                  shared scratchpad entry at the key equals the value (cards
                  write entries via the workflow_set tool). Blank key = never
                  halt.
                </small>
                <label>
                  <span>Ask me before the next card</span>
                  <input
                    placeholder="a yes/no question, e.g. Do you own this system?"
                    maxLength={500}
                    data-testid="wf-confirm-question"
                    value={draft.nodeConfig?.confirmBeforeNext ?? ""}
                    onChange={(e) =>
                      patchCfg({ confirmBeforeNext: e.target.value || null })
                    }
                  />
                </label>
                <small className="wf-field-hint">
                  Froglips asks you this itself after the card finishes. Only Yes
                  continues; No, closing the question, or 10 minutes without an
                  answer stops the flow. Blank = do not ask.
                </small>
                {draft.nodeType !== "budget" && (
                  <>
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: 8,
                      }}
                    >
                      <label>
                        <span>Budget: max tokens</span>
                        <input
                          type="number"
                          min={1}
                          step={64}
                          placeholder="no limit"
                          value={draft.nodeConfig?.maxTokens ?? ""}
                          onChange={(e) => {
                            const v =
                              e.target.value === ""
                                ? null
                                : Math.floor(Number(e.target.value));
                            patchCfg({
                              maxTokens:
                                v != null && Number.isFinite(v) && v > 0
                                  ? Math.min(1_000_000, v)
                                  : null,
                            });
                          }}
                        />
                      </label>
                      <label>
                        <span>Budget: max seconds</span>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          placeholder="no limit"
                          value={
                            draft.nodeConfig?.maxMs != null
                              ? Math.round(draft.nodeConfig.maxMs / 1000)
                              : ""
                          }
                          onChange={(e) => {
                            const v =
                              e.target.value === ""
                                ? null
                                : Math.floor(Number(e.target.value));
                            patchCfg({
                              maxMs:
                                v != null && Number.isFinite(v) && v > 0
                                  ? Math.min(3600, v) * 1000
                                  : null,
                            });
                          }}
                        />
                      </label>
                    </div>
                    <label>
                      <span>When budget hit</span>
                      <select
                        value={draft.nodeConfig?.onExceed ?? "best"}
                        onChange={(e) =>
                          patchCfg({
                            onExceed: e.target.value as "stop" | "best",
                          })
                        }
                      >
                        <option value="best">Return best effort so far</option>
                        <option value="stop">Fail the card</option>
                      </select>
                    </label>
                    <small className="wf-field-hint">
                      Ceilings apply to every node type — the token cap per
                      model call, the seconds for the whole card. Blank = no
                      limit.
                    </small>
                  </>
                )}
              </div>
            </details>
            <ToolPicker
              selected={draft.tools}
              onChange={setTools}
              onToggleOne={toggleTool}
            />
            {onTest && <TestCardSection draft={draft} onTest={onTest} />}
          </div>
          <div className="wf-form-foot">
            <button type="button" className="wf-btn" onClick={handleCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="wf-btn wf-btn-primary"
              onClick={handleSave}
              disabled={saveErr != null}
              title={saveErr ?? "Save card"}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Test this card (single-card dry-run) ─────────────────────────────────
 * A collapsible section that runs the CURRENT draft in isolation against a
 * user-typed sample input, streaming the output inline. Uses the parent's
 * `onTest` (wired to the workflow runner) so the card runs exactly as it would
 * in a real chain — same model/backend/tools/approval policy — but without the
 * rest of the graph and without recording a run in history. The sample input
 * is fed in as the upstream handoff so cards that consume "previous step
 * output" can be exercised without wiring a real predecessor.
 */
function TestCardSection({
  draft,
  onTest,
}: {
  draft: WorkflowCard;
  onTest: NonNullable<Props["onTest"]>;
}) {
  const [sample, setSample] = useState("");
  const [output, setOutput] = useState("");
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Closing the form (Save/Cancel) stops a test in progress; going to another
  // page does not.
  const rootRef = useRef<HTMLDetailsElement>(null);
  useUnmountOnly(rootRef, () => abortRef.current?.abort());

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const run = useCallback(async () => {
    setErr(null);
    setOutput("");
    setDone(false);
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      // Stream deltas straight into the output buffer. The runner already caps
      // a card's output; this view just appends what it streams.
      const final = await onTest(
        draft,
        sample,
        (text) => setOutput((prev) => prev + text),
        ac.signal,
      );
      if (!ac.signal.aborted) {
        // Prefer the final text (post-cap) when present; otherwise keep the
        // streamed buffer (some backends don't stream a separate final).
        if (final) setOutput(final);
        setDone(true);
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setRunning(false);
    }
  }, [draft, onTest, sample]);

  return (
    <details
      ref={rootRef}
      className="wf-field wf-collapse"
      data-testid="wf-test-card"
    >
      <summary className="wf-collapse-summary">
        <span>Test this card</span>
      </summary>
      <div className="wf-collapse-body" style={{ display: "grid", gap: 8 }}>
        <label className="wf-field" style={{ margin: 0 }}>
          <span>Sample input (optional)</span>
          <textarea
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            rows={2}
            placeholder="Stand in for the previous card's output. Leave blank to run with no upstream input."
            data-testid="wf-test-input"
          />
        </label>
        <div style={{ display: "flex", gap: 8 }}>
          {running ? (
            <button
              type="button"
              className="wf-btn wf-btn-danger"
              onClick={stop}
              data-testid="wf-test-stop"
            >
              Stop test
            </button>
          ) : (
            <button
              type="button"
              className="wf-btn wf-btn-primary"
              onClick={() => void run()}
              data-testid="wf-test-run"
            >
              Run test
            </button>
          )}
        </div>
        <small className="wf-field-hint">
          Runs only this card with your current (unsaved) edits — no chain, and
          this test is not recorded in run history.
        </small>
        {err && (
          <p className="wf-field-error" role="alert" data-testid="wf-test-error">
            <VisibleText text={err} />
          </p>
        )}
        {(running || output || done) && (
          <pre className="wf-run-output" data-testid="wf-test-output">
            {output ? <VisibleText text={output} /> : running ? "Running…" : "(no output)"}
          </pre>
        )}
      </div>
    </details>
  );
}

/* ── Schedule picker ──────────────────────────────────────────────────────
 * A friendly mode selector that emits the same schedule grammar the Rust
 * scheduler parses, with a raw escape hatch for power users. On open it
 * decodes the stored string back into the matching mode (see
 * `decodeSchedule`) so editing round-trips; the `mode` is local UI state
 * while the canonical value lives on the card's `schedule` field.
 *
 * Each mode owns its own controlled sub-fields. Switching mode immediately
 * re-emits a schedule string for the new mode (so the parent + validator
 * stay in sync) EXCEPT for "manual" (emits null) and "raw" (leaves the
 * stored value untouched so the user can hand-edit it).
 */
const SchedulePicker = memo(function SchedulePicker({
  schedule,
  error,
  warning,
  onChange,
}: {
  schedule: string | null;
  error: string | null;
  warning: string | null;
  onChange: (schedule: string | null) => void;
}) {
  // Decode ONCE per opened card (keyed on the card's value at mount). The
  // decoded parts seed the sub-field state; thereafter the sub-fields are the
  // source of truth and `schedule` follows them. Re-decoding on every keystroke
  // would fight the user (e.g. typing "9:5" in the time box mid-edit).
  const [parts, setParts] = useState(() => decodeSchedule(schedule));
  // `lastEmitted` holds the exact string WE last pushed up via `emit`. The
  // re-seed effect uses it to distinguish "the parent echoed our own edit
  // back" (skip — the sub-fields already match) from "the schedule changed
  // externally" (re-decode — a fresh card, or a programmatic reset). Without
  // this guard the echo of our own `emit` re-decodes mid-edit and, for
  // values that don't survive a round-trip verbatim (e.g. a cleared count
  // emitting `every 0m`), snaps the field out from under the user.
  const lastEmitted = useRef<string | null>(schedule);
  useEffect(() => {
    if (schedule !== lastEmitted.current) {
      lastEmitted.current = schedule;
      setParts(decodeSchedule(schedule));
    }
  }, [schedule]);

  const update = (
    next: Partial<ReturnType<typeof decodeSchedule>>,
  ): ReturnType<typeof decodeSchedule> => {
    const merged = { ...parts, ...next };
    setParts(merged);
    return merged;
  };

  // Build the schedule string for the active mode from `p`, then push it up.
  // Record what we emit so the re-seed effect can ignore the echo.
  const emit = (p: ReturnType<typeof decodeSchedule>) => {
    const push = (s: string | null) => {
      lastEmitted.current = s;
      onChange(s);
    };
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

  const onMode = (mode: ScheduleMode) => {
    const merged = update({ mode });
    if (mode === "raw") return; // leave the stored value for hand-editing
    emit(merged);
  };

  // Toggle one weekday in/out of the weekly selection, then re-emit.
  const toggleDay = (day: number) => {
    const has = parts.weeklyDays.includes(day);
    const next = has
      ? parts.weeklyDays.filter((d) => d !== day)
      : [...parts.weeklyDays, day].sort((a, b) => a - b);
    emit(update({ weeklyDays: next }));
  };

  // Computed next-fire instant for the CURRENT schedule string, recomputed when
  // it changes. Shown beneath the picker so the user can confirm a daily/weekly/
  // interval/one-shot fires when they expect. Pure local-time math (mirrors the
  // Rust scheduler's wall clock); null = manual / past one-shot / nothing to show.
  const nextFire = useMemo(() => nextFireFor(schedule), [schedule]);

  return (
    <div className="wf-field">
      <span>Schedule (blank = manual)</span>
      <div
        className="wf-sched-modes"
        role="radiogroup"
        aria-label="Schedule mode"
      >
        {(
          [
            ["manual", "Manual"],
            ["every", "Every"],
            ["daily", "Daily"],
            ["weekly", "Weekly"],
            ["at", "On a date"],
            ["raw", "Advanced"],
          ] as Array<[ScheduleMode, string]>
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={parts.mode === value}
            className={`wf-sched-mode${parts.mode === value ? " selected" : ""}`}
            onClick={() => onMode(value)}
          >
            {label}
          </button>
        ))}
      </div>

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
            onChange={(e) => emit(update({ everyN: e.target.value }))}
          />
          <select
            aria-label="Interval unit"
            value={parts.everyUnit}
            onChange={(e) =>
              emit(update({ everyUnit: e.target.value as "m" | "h" }))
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
            onChange={(e) => emit(update({ dailyTime: e.target.value }))}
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
              onChange={(e) => emit(update({ weeklyTime: e.target.value }))}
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
            onChange={(e) => emit(update({ atLocal: e.target.value }))}
          />
        </div>
      )}

      {parts.mode === "raw" && (
        <input
          aria-label="Raw schedule"
          value={schedule ?? ""}
          onChange={(e) => {
            // Record the edit as ours so the re-seed effect doesn't yank the
            // user out of raw mode the instant they type a recognized form
            // (e.g. "every 30m"). The mode only changes on an explicit mode
            // button click; raw stays raw while hand-editing.
            const next = e.target.value || null;
            lastEmitted.current = next;
            onChange(next);
          }}
          placeholder="every 30m · daily 09:00 · weekly mon,fri 09:00 · at 2026-06-12T09:00"
          aria-invalid={error != null}
        />
      )}

      {error && (
        <p className="wf-field-error" role="alert">
          {error}
        </p>
      )}
      {!error && warning && (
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
      {/* Scheduled runs are driven by an in-app timer (the Rust scheduler scans
          every ~30s while the process is alive) — there is no background
          daemon. Make that limitation explicit on any non-manual schedule so a
          user doesn't expect a 9am run to fire while the app is closed. */}
      {parts.mode !== "manual" && (
        <p
          className="wf-field-hint wf-sched-warn"
          data-testid="wf-sched-app-open-warning"
        >
          ⚠ Scheduled runs only fire while Froglips is open — they will not run
          in the background or while the app is quit.
        </p>
      )}
      <small className="wf-field-hint">{HINT}</small>
    </div>
  );
});

/** A one-line replacement for `command`, shown in full before it is used. */
function OneLineOffer({
  command,
  onUse,
  onDismiss,
}: {
  command: string | null;
  onUse: (cmd: string) => void;
  onDismiss?: () => void;
}) {
  return (
    <p className="wf-field-hint" data-testid="wf-verify-cmd-offer">
      {command ? (
        <>
          As one line: <code>{command}</code>{" "}
          <button
            type="button"
            className="wf-btn"
            data-testid="wf-verify-cmd-use"
            onClick={() => onUse(command)}
          >
            Use this
          </button>
        </>
      ) : (
        "These lines cannot be joined safely. Enter one command, or put the steps in a script and run that."
      )}
      {onDismiss && (
        <>
          {" "}
          <button type="button" className="wf-btn" onClick={onDismiss}>
            Cancel
          </button>
        </>
      )}
    </p>
  );
}

/** Characters in a text box that do not show in it; a run removes them
 *  before the model reads the text. */
function HiddenCharsNote({
  text,
  onRemove,
}: {
  text: string | null | undefined;
  onRemove: (clean: string) => void;
}) {
  const count = text ? countHiddenChars(text) : 0;
  if (!text || count === 0) return null;
  return (
    <div className="wf-field-hint wf-sched-warn" data-testid="wf-hidden-chars">
      This text holds {count} hidden character{count === 1 ? "" : "s"} that the
      box above does not show. A run removes them before the model reads it:
      <pre
        style={{
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          margin: "4px 0",
          fontSize: 12,
        }}
      >
        <VisibleText text={text} />
      </pre>
      <button type="button" className="wf-btn" onClick={() => onRemove(stripHiddenChars(text))}>
        Remove them
      </button>
    </div>
  );
}

/** Why the verify command cannot be saved, with every hidden character shown. */
function VerifyCommandError({
  command,
  onFix,
}: {
  command?: string | null;
  onFix: (cmd: string) => void;
}) {
  const trimmed = command?.trim();
  const problem = verifyCommandProblem(trimmed);
  if (!trimmed || !problem) return null;
  return (
    <>
      <p className="wf-field-error" data-testid="wf-verify-cmd-error">
        {problem} As written: <code>{visibleCommandText(trimmed)}</code>
      </p>
      <OneLineOffer command={oneLineVerifyCommand(trimmed)} onUse={onFix} />
    </>
  );
}

/**
 * A single-line verify command field: pasted lines are joined only once the
 * user accepts the result, and a saved multi-line command stays read-only.
 */
function VerifyCommandField({
  value,
  onChange,
}: {
  value: string | null | undefined;
  onChange: (cmd: string | null) => void;
}) {
  const current = value ?? "";
  const [pasted, setPasted] = useState<{ result: string | null } | null>(null);
  const locked = hasLineBreak(current.trim());
  return (
    <>
      <label>
        <span>Verify command (optional)</span>
        <input
          type="text"
          data-testid="wf-verify-cmd"
          placeholder="e.g. npm test --silent"
          value={current}
          readOnly={locked}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (!hasLineBreak(text.trim())) return;
            e.preventDefault();
            const el = e.currentTarget;
            const start = el.selectionStart ?? current.length;
            const end = el.selectionEnd ?? start;
            const line = oneLineVerifyCommand(text);
            setPasted({
              result:
                line == null
                  ? null
                  : `${current.slice(0, start)}${line}${current.slice(end)}`,
            });
          }}
          onChange={(e) => {
            setPasted(null);
            onChange(e.target.value || null);
          }}
        />
      </label>
      {pasted && (
        <>
          <p className="wf-field-hint">
            The pasted text has more than one line. A verify command is one line.
          </p>
          <OneLineOffer
            command={pasted.result}
            onUse={(cmd) => {
              setPasted(null);
              onChange(cmd);
            }}
            onDismiss={() => setPasted(null)}
          />
        </>
      )}
      <VerifyCommandError command={value} onFix={(cmd) => onChange(cmd)} />
      {locked && (
        <button
          type="button"
          className="wf-btn"
          data-testid="wf-verify-cmd-clear"
          onClick={() => onChange(null)}
        >
          Clear the command
        </button>
      )}
    </>
  );
}

/* ── Orchestration node config editor ────────────────────────────────────
 * Shown only for non-"agent" node types. Renders the subset of
 * WorkflowNodeConfig fields relevant to the active node type. Each control
 * writes through `patch`, which merges one key into the config object so the
 * other fields survive. Numbers are clamped to the same bounds the loader
 * (`normalizeNodeConfig`) enforces so the live value matches what persists.
 */
function NodeConfigEditor({
  nodeType,
  config,
  models,
  presets,
  onChange,
}: {
  nodeType: WorkflowNodeType;
  config: WorkflowNodeConfig;
  models: ModelEntry[];
  presets: Array<{ id: string; name: string }>;
  onChange: (cfg: WorkflowNodeConfig) => void;
}) {
  const patch = (p: Partial<WorkflowNodeConfig>) =>
    onChange({ ...config, ...p });
  const num = (v: string, lo: number, hi: number): number | undefined => {
    if (v === "") return undefined;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : undefined;
  };

  return (
    <div
      className="wf-field"
      style={{
        border: "1px solid var(--border-subtle)",
        borderRadius: 8,
        padding: 10,
        display: "grid",
        gap: 10,
      }}
    >
      <span style={{ fontWeight: 600 }}>Orchestration settings</span>

      {(nodeType === "moa" || nodeType === "consistency") && (
        <>
          <label>
            <span>{nodeType === "moa" ? "Proposers" : "Samples"} (2–8)</span>
            <input
              type="number"
              min={2}
              max={8}
              step={1}
              placeholder={nodeType === "moa" ? "3" : "5"}
              value={config.members ?? ""}
              onChange={(e) => patch({ members: num(e.target.value, 2, 8) })}
            />
          </label>
          {nodeType === "consistency" && (
            <label>
              <span>Aggregate by</span>
              <select
                value={config.voteMode ?? "synth"}
                onChange={(e) =>
                  patch({ voteMode: e.target.value as "synth" | "vote" })
                }
              >
                <option value="synth">Merge (synthesize)</option>
                <option value="vote">Majority vote</option>
              </select>
            </label>
          )}
          <label>
            <span>Synthesis instruction (optional)</span>
            <textarea
              rows={2}
              placeholder="How to merge the proposals into one answer."
              value={config.synthPrompt ?? ""}
              onChange={(e) => patch({ synthPrompt: e.target.value || null })}
            />
          </label>
          <NodeModelSelect
            label="Synthesis model (optional)"
            models={models}
            model={config.synthModel ?? null}
            backend={config.synthBackend ?? null}
            onChange={(m, b) => patch({ synthModel: m, synthBackend: b })}
          />
          <small className="wf-field-hint">
            The {nodeType === "moa" ? "proposers" : "samples"} run in parallel
            against the card's model; for a model on this Mac, Settings →
            Backends → Concurrent local inference (1 by default) sets how many
            of their model calls run at once. Same-model fan-out is cheap on
            RAM — the model loads once (only the KV cache grows). Choosing a{" "}
            <em>different</em> synthesis model
            loads a second model, so leave it blank on a memory-tight machine.
          </small>
        </>
      )}

      {nodeType === "critic" && (
        <>
          <div
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}
          >
            <label>
              <span>Max iterations (1–6)</span>
              <input
                type="number"
                min={1}
                max={6}
                step={1}
                placeholder="3"
                value={config.maxIters ?? ""}
                onChange={(e) => patch({ maxIters: num(e.target.value, 1, 6) })}
              />
            </label>
            <label>
              <span>Pass score (0–100)</span>
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                placeholder="80"
                value={config.passThreshold ?? ""}
                onChange={(e) =>
                  patch({ passThreshold: num(e.target.value, 0, 100) })
                }
              />
            </label>
          </div>
          <label>
            <span>Critic instruction (optional)</span>
            <textarea
              rows={2}
              placeholder="How the critic should judge + score the draft."
              value={config.criticPrompt ?? ""}
              onChange={(e) => patch({ criticPrompt: e.target.value || null })}
            />
          </label>
          <NodeModelSelect
            label="Critic model (optional)"
            models={models}
            model={config.criticModel ?? null}
            backend={config.criticBackend ?? null}
            onChange={(m, b) => patch({ criticModel: m, criticBackend: b })}
          />
          <label>
            <span>Critic system prompt (optional)</span>
            <textarea
              rows={2}
              placeholder="Persona for the critique pass only. Blank = inherit this card's persona."
              value={config.criticSystemPrompt ?? ""}
              onChange={(e) =>
                patch({ criticSystemPrompt: e.target.value || null })
              }
            />
          </label>
          <VerifyCommandField
            value={config.verifyCmd}
            onChange={(verifyCmd) => patch({ verifyCmd })}
          />
          <small
            className="wf-field-hint"
            style={{ color: "var(--danger, #d33)" }}
          >
            Runs as a REAL shell command on your machine before every critique
            that can still lead to a revision (all but the last) — exit code +
            output ground the critic's score. Needs
            auto-approve, like the run_shell tool; if the command cannot run,
            the card fails. Only set commands you would run yourself in a
            terminal.
          </small>
        </>
      )}

      {nodeType === "cascade" && (
        <>
          <label>
            <span>Escalate if score below (0–100)</span>
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              placeholder="70"
              value={config.passThreshold ?? ""}
              onChange={(e) =>
                patch({ passThreshold: num(e.target.value, 0, 100) })
              }
            />
          </label>
          <NodeModelSelect
            label="Escalation model (stronger / :cloud)"
            models={models}
            model={config.escalateModel ?? null}
            backend={config.escalateBackend ?? null}
            onChange={(m, b) => patch({ escalateModel: m, escalateBackend: b })}
          />
          <NodeModelSelect
            label="Scorer model (optional)"
            models={models}
            model={config.criticModel ?? null}
            backend={config.criticBackend ?? null}
            onChange={(m, b) => patch({ criticModel: m, criticBackend: b })}
          />
        </>
      )}

      {nodeType === "router" && (
        <>
          <RouteEditor
            routes={config.routes ?? []}
            models={models}
            presets={presets}
            onChange={(routes) => patch({ routes })}
          />
          <NodeModelSelect
            label="Classifier model (optional)"
            models={models}
            model={config.routerModel ?? null}
            backend={config.routerBackend ?? null}
            onChange={(m, b) => patch({ routerModel: m, routerBackend: b })}
          />
        </>
      )}

      {nodeType === "blackboard" && (
        <label>
          <span>Operation</span>
          <select
            value={config.blackboardOp ?? "snapshot"}
            onChange={(e) =>
              patch({
                blackboardOp: e.target.value as
                  | "summarize"
                  | "snapshot"
                  | "clear",
              })
            }
          >
            <option value="snapshot">Snapshot (dump shared state)</option>
            <option value="summarize">Summarize (brief the next agent)</option>
            <option value="clear">Clear (reset shared state)</option>
          </select>
        </label>
      )}

      {nodeType === "budget" && (
        <>
          <div
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}
          >
            <label>
              <span>Max tokens</span>
              <input
                type="number"
                min={1}
                step={64}
                placeholder="unlimited"
                value={config.maxTokens ?? ""}
                onChange={(e) =>
                  patch({ maxTokens: num(e.target.value, 1, 1_000_000) })
                }
              />
            </label>
            <label>
              <span>Max seconds</span>
              <input
                type="number"
                min={1}
                step={1}
                placeholder="unlimited"
                value={
                  config.maxMs != null ? Math.round(config.maxMs / 1000) : ""
                }
                onChange={(e) => {
                  const s = num(e.target.value, 1, 3600);
                  patch({ maxMs: s == null ? null : s * 1000 });
                }}
              />
            </label>
          </div>
          <label>
            <span>When ceiling hit</span>
            <select
              value={config.onExceed ?? "best"}
              onChange={(e) =>
                patch({ onExceed: e.target.value as "stop" | "best" })
              }
            >
              <option value="best">Return best effort so far</option>
              <option value="stop">Fail the card</option>
            </select>
          </label>
        </>
      )}

      {nodeType === "parallel" && (
        <>
          <label>
            <span>Branches (2–8)</span>
            <input
              type="number"
              min={2}
              max={8}
              step={1}
              placeholder="3"
              // Ignored when explicit branch prompts are set below (those define
              // the branch count); applies only to the identical-pass fallback.
              disabled={(config.branchPrompts ?? []).length > 0}
              value={config.members ?? ""}
              onChange={(e) => patch({ members: num(e.target.value, 2, 8) })}
            />
          </label>
          <label>
            <span>Branch prompts (optional, one per line, up to 8)</span>
            <BranchPromptsInput
              rows={3}
              placeholder={
                "Leave blank to run the card task N identical times.\n" +
                "Or list one task per line — each runs as its own branch:\n" +
                "Summarize the document\nList the top risks"
              }
              // Persist as a string[] (one non-blank line per branch). Blank
              // textarea → clear the field so the card falls back to `members`.
              value={config.branchPrompts ?? []}
              onChange={(lines) =>
                patch({ branchPrompts: lines.length > 0 ? lines : null })
              }
            />
          </label>
          <small className="wf-field-hint">
            Branches run concurrently (bounded) against the card's model and
            their outputs are collected verbatim under per-branch headings — no
            synthesis pass. Use explicit branch prompts for genuinely different
            sub-tasks, or leave them blank for N independent attempts at the same
            task. Same-model fan-out is cheap on RAM — the model loads once
            (only the KV cache grows); for a model on this Mac, Settings →
            Backends → Concurrent local inference (1 by default) sets how many
            branch model calls run at once.
          </small>
        </>
      )}
    </div>
  );
}

/** Model dropdown that pins backend alongside the id (backend::id encoding),
 *  matching the main Model picker. Empty = inherit the card's model. */
function NodeModelSelect({
  label,
  models,
  model,
  backend,
  onChange,
}: {
  label: string;
  models: ModelEntry[];
  model: string | null;
  backend: string | null;
  onChange: (model: string | null, backend: string | null) => void;
}) {
  const value = model
    ? `${backend ?? findModelBackend(models, model) ?? ""}::${model}`
    : "";
  return (
    <label>
      <span>{label}</span>
      <select
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "") {
            onChange(null, null);
            return;
          }
          const sep = v.indexOf("::");
          if (sep < 0) {
            onChange(v, null);
            return;
          }
          onChange(v.slice(sep + 2), v.slice(0, sep) || null);
        }}
      >
        <option value="">Inherit card model</option>
        {models.map((m) => (
          <option key={`${m.backend}::${m.id}`} value={`${m.backend}::${m.id}`}>
            {m.id} ({m.backend})
          </option>
        ))}
        {model && !models.some((m) => m.id === model) && (
          <option value={`${backend ?? ""}::${model}`}>
            {model}
            {backend ? ` (${backend})` : " (pinned)"}
          </option>
        )}
      </select>
    </label>
  );
}

/** Add/remove/edit the candidate routes for a router node. */
function RouteEditor({
  routes,
  models,
  presets,
  onChange,
}: {
  routes: WorkflowRoute[];
  models: ModelEntry[];
  presets: Array<{ id: string; name: string }>;
  onChange: (routes: WorkflowRoute[]) => void;
}) {
  const update = (i: number, p: Partial<WorkflowRoute>) =>
    onChange(routes.map((r, idx) => (idx === i ? { ...r, ...p } : r)));
  const remove = (i: number) => onChange(routes.filter((_, idx) => idx !== i));
  const add = () =>
    onChange([
      ...routes,
      { label: "", when: "", model: null, backend: null, preset: null },
    ]);

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <span>Routes</span>
      {routes.length === 0 && (
        <small className="wf-field-hint">
          No routes yet — add at least one so the classifier has somewhere to
          send the task.
        </small>
      )}
      {routes.map((r, i) => (
        <div
          key={i}
          style={{
            display: "grid",
            gap: 4,
            border: "1px solid var(--border-subtle)",
            borderRadius: 6,
            padding: 8,
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 2fr auto",
              gap: 6,
            }}
          >
            <input
              placeholder="label (e.g. code)"
              value={r.label}
              onChange={(e) => update(i, { label: e.target.value })}
            />
            <input
              placeholder="when… (e.g. task is about programming)"
              value={r.when}
              onChange={(e) => update(i, { when: e.target.value })}
            />
            <button
              type="button"
              className="wf-btn"
              onClick={() => remove(i)}
              title="Remove route"
            >
              <X size={14} />
            </button>
          </div>
          <div
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}
          >
            <NodeModelSelect
              label="Model"
              models={models}
              model={r.model ?? null}
              backend={r.backend ?? null}
              onChange={(m, b) => update(i, { model: m, backend: b })}
            />
            <label>
              <span>Role</span>
              <select
                value={r.preset ?? ""}
                onChange={(e) => update(i, { preset: e.target.value || null })}
              >
                <option value="">Inherit card role</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      ))}
      <button type="button" className="wf-btn" onClick={add}>
        + Add route
      </button>
    </div>
  );
}

/* ── Grouped tool picker ─────────────────────────────────────────────────
 * Renders ALL_TOOLS bucketed by `TOOL_CATEGORIES`. Each group has:
 *   - a header row with a tri-state master checkbox (none/some/all)
 *   - a disclosure ▸/▾ toggle that remembers collapse state in localStorage
 *   - "N of M selected" indicator
 * Tools not in any category surface in an auto-generated "Other" group
 * so a contributor adding a new tool without categorizing it produces a
 * visible signal instead of silent omission.
 */
/** The non-blank lines of `text`, as many as a card may have branches. */
const branchLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 8);

/** Keeps what is typed as typed (spaces, a new empty line) and hands on only
 *  the finished lines. */
function BranchPromptsInput({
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

/** How a Flow handles a tool whose effect outlasts the run. */
const NEEDS_PERSON_HINT =
  "Keeps something after the run (a memory, the clipboard, an opened result, a saved skill or a saved Flow), " +
  "so you approve every call yourself: a run you start asks you, with or " +
  "without auto-approve, and a scheduled run does not offer it.";

const ToolPicker = memo(function ToolPicker({
  selected,
  onChange,
  onToggleOne,
}: {
  selected: string[];
  onChange: (next: string[]) => void;
  onToggleOne: (tool: string) => void;
}) {
  // Memoize group resolution — TOOL_CATEGORIES is constant, ALL_TOOLS is
  // module-constant; the result only changes if a contributor edits the
  // source. Recomputing per-render is fine but the memo also keeps the
  // dev-console warning from firing on every render of a card.
  // Tools a template or an import gave the card that the list does not offer.
  const [unlisted] = useState(() =>
    selected.filter((t) => !ALL_TOOLS.includes(t)),
  );
  const groups = useMemo(
    () => [
      ...resolveToolGroups(ALL_TOOLS),
      ...(unlisted.length > 0
        ? [
            {
              id: "card-only",
              label: "Set by this card",
              description: "Tools this card came with",
              tools: unlisted,
            },
          ]
        : []),
    ],
    [unlisted],
  );

  const [collapse, setCollapse] = useState<CollapseMap>(() =>
    loadCollapseState(),
  );

  const toggleCollapse = (id: string, defaultClosed: boolean) => {
    setCollapse((prev) => {
      // If the user has never touched this group, prev[id] is undefined
      // and the rule-based default applies. Toggle inverts whatever the
      // user is currently looking at — defaultClosed when undefined.
      const current = prev[id] ?? defaultClosed;
      const next = { ...prev, [id]: !current };
      saveCollapseState(next);
      return next;
    });
  };

  return (
    <div className="wf-field">
      <span>Tools</span>
      <div className="wf-tool-categories">
        {groups.map((cat) => {
          const master = masterStateOf(selected, cat.tools);
          const hits = cat.tools.reduce(
            (n, t) => n + (selected.includes(t) ? 1 : 0),
            0,
          );
          const ruleDefault = defaultCollapsed(hits, cat.tools.length);
          const isCollapsed = collapse[cat.id] ?? ruleDefault;
          // Layout discipline: every interactive control inside the
          // picker is a <button>, not a <label>+<input type=checkbox>.
          // The native-checkbox approach went through three regressions
          // (checkbox at far left with confusing distance to the label,
          // checkbox overlapping the label text mid-row, label text
          // invisible). Buttons can't disappear, can't be overlaid by
          // their text content, can't have their click hijacked by a
          // parent label association, and render the same way across
          // every theme.
          return (
            <div key={cat.id} className="wf-tool-cat">
              <div className="wf-tool-cat-head">
                <button
                  type="button"
                  className="wf-tool-cat-disclose"
                  aria-expanded={!isCollapsed}
                  aria-controls={`wf-tool-cat-body-${cat.id}`}
                  onClick={() => toggleCollapse(cat.id, ruleDefault)}
                  title={cat.description}
                >
                  <span aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>{" "}
                  {cat.label}
                </button>
                <button
                  type="button"
                  className="wf-tool-cat-master"
                  aria-pressed={master === "all"}
                  data-state={master}
                  onClick={() =>
                    onChange(applyMasterToggle(selected, cat.tools))
                  }
                  title={
                    master === "all"
                      ? `Deselect all ${cat.label} tools`
                      : `Select all ${cat.label} tools`
                  }
                >
                  <span className="wf-tool-cat-count">
                    {hits} / {cat.tools.length}
                  </span>
                  <span className="wf-tool-cat-master-glyph" aria-hidden="true">
                    {master === "all" ? "☑" : master === "some" ? "◐" : "☐"}
                  </span>
                </button>
              </div>
              {!isCollapsed && (
                <div
                  id={`wf-tool-cat-body-${cat.id}`}
                  className="wf-tool-cat-body"
                >
                  {cat.tools.map((tool) => {
                    const isOn = selected.includes(tool);
                    const asks = OUTLIVES_RUN_TOOLS.has(tool);
                    return (
                      <button
                        key={tool}
                        type="button"
                        className={asks ? "wf-tool-item wf-tool-item-asks" : "wf-tool-item"}
                        data-on={isOn}
                        aria-pressed={isOn}
                        onClick={() => onToggleOne(tool)}
                        title={asks ? NEEDS_PERSON_HINT : undefined}
                      >
                        <span className="wf-tool-item-name">{tool}</span>
                        {asks && (
                          <span className="wf-tool-item-note" data-testid={`wf-tool-needs-person-${tool}`}>
                            asks you
                          </span>
                        )}
                        <span className="wf-tool-item-check" aria-hidden="true">
                          {isOn ? "☑" : "☐"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="wf-field-hint">
        No tools selected = the role&apos;s own tools. A role without a tool
        list, such as General, gets every tool, including shell, the web and
        connected MCP servers. Click a category checkbox to toggle every tool in
        that group at once.
      </p>
    </div>
  );
});
