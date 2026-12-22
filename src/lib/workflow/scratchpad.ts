/**
 * Workflow scratchpad: a per-run shared blob that cards can write to + read
 * from. Solves the "I want to pass structured state between cards without
 * stuffing it into the prose handoff" pain point.
 *
 * Lifetime: one workflow run. Runner sets the active scratchpad on `start`,
 * clears it on `end`. Between those points, the `workflow_set` /
 * `workflow_get` / `workflow_keys` tools dispatch through this module.
 *
 * Only one pad is in use at a time. `beginRun` hands the run a handle; the
 * cards pass it on in their run options, and the tool permission check
 * refuses the workflow-only tools to any run (chat, remote, a leftover from an
 * earlier Flow) that does not hold the handle of the pad in use.
 *
 * Cap: 64 KiB total JSON size. Cards that exceed it get an error result;
 * UX surface is a console diag + the tool returns ok:false so the model
 * sees the failure.
 */

import { logDiag } from "../diagnostics";
import { hasOwnKey } from "../own-key";
import { fenceUntrustedData } from "../agent-loop/untrusted-fence";

export const SCRATCHPAD_MAX_BYTES = 64 * 1024;
/** Hard cap on key count — prevents a runaway card from filling the pad
 *  with tens of thousands of tiny entries even when byte count stays low.
 *  Audit M10 (2026-05-27). */
export const SCRATCHPAD_MAX_KEYS = 256;

/** Internal shape — kept narrow so the keys/values remain JSON-roundtrip-safe. */
type ScratchValue =
  | string
  | number
  | boolean
  | null
  | ScratchObj
  | ScratchValue[];
interface ScratchObj {
  [k: string]: ScratchValue;
}

/**
 * Held by the cards of one Flow run and the helpers they start. The workflow-only
 * tools work only for a run that holds the pad currently in use.
 */
export interface ScratchpadRun {
  readonly workflowId: number;
}

interface ActiveScratchpad {
  run: ScratchpadRun;
  workflowId: number;
  runStartedAt: number;
  data: Record<string, ScratchValue>;
  /** Cached byte total. Maintained incrementally so setEntry doesn't
   *  re-stringify the entire pad on every write (was O(n²) over a card
   *  that writes many keys — audit M10). Updated by recomputing only
   *  the changed key's contribution. */
  bytesUsed: number;
}

let active: ActiveScratchpad | null = null;

/** A pad whose keys are only what cards stored: a key named `__proto__` or
 *  `constructor` is an entry like any other, never an object member. */
function emptyPad(): Record<string, ScratchValue> {
  return Object.create(null) as Record<string, ScratchValue>;
}

/** Called by the workflow runner before any card runs. Initializes an
 *  empty scratchpad scoped to this run.
 *
 *  Audit M9 (2026-05-27): previously last-call-wins silently. Two
 *  scheduled triggers firing during an in-flight run would overwrite
 *  the live scratchpad mid-flight. Now refuses if a run is already
 *  active and logs a diag — the caller is expected to dedupe before
 *  reaching here (handleWorkflowTrigger). */
export function beginRun(workflowId: number): ScratchpadRun | null {
  if (active !== null) {
    logDiag({
      level: "warn",
      source: "workflow-scratchpad",
      message: "beginRun refused: a workflow run is already active",
      detail: {
        existingWorkflowId: active.workflowId,
        requestedWorkflowId: workflowId,
      },
    });
    return null;
  }
  const run: ScratchpadRun = Object.freeze({ workflowId });
  active = {
    run,
    workflowId,
    runStartedAt: Date.now(),
    data: emptyPad(),
    bytesUsed: 2, // "{}" baseline
  };
  return run;
}

/** True only for the handle of the Flow run whose pad is in use now. */
export function isActiveRun(run: ScratchpadRun | null | undefined): boolean {
  return run != null && active !== null && active.run === run;
}

/** Called by the workflow runner when the run terminates (success,
 *  failure, abort). Releases the scratchpad so subsequent chat-mode
 *  calls to the workflow_* tools return "not in workflow". Only the run
 *  holding the pad in use can release it. */
export function endRun(run: ScratchpadRun | null | undefined): void {
  if (isActiveRun(run)) active = null;
}

/** Empty the pad WITHOUT ending the run. Used by the `blackboard`
 *  orchestration node's "clear" op so downstream cards start from a clean
 *  shared state. Returns true if a pad was cleared; nothing changes unless
 *  `run` holds the pad in use. */
export function clearAll(run: ScratchpadRun | null | undefined): boolean {
  if (!active || !isActiveRun(run)) return false;
  active.data = emptyPad();
  active.bytesUsed = 2; // "{}" baseline
  return true;
}

/** Bytes a single key:value pair contributes to the JSON object form,
 *  including the leading comma when not the first key. Takes the value's
 *  ALREADY-stringified JSON so a caller that holds it (setEntry) doesn't
 *  re-stringify the same value twice. Stringify of the KEY only here — no
 *  whole-pad rescan. (Audit M10; single-stringify follow-up 2026-06.) */
function pairBytes(key: string, valueJson: string, isFirst: boolean): number {
  // `"key":<value>` plus the comma separator if not first.
  return (
    JSON.stringify(key).length +
    1 + // ':'
    valueJson.length +
    (isFirst ? 0 : 1) // ','
  );
}

/** Set a scratchpad entry. Returns ok:false when no run is active OR
 *  when the new size would exceed the cap. */
export function setEntry(
  key: string,
  value: ScratchValue,
): {
  ok: boolean;
  kind?: string;
  message?: string;
} {
  if (!active) {
    return {
      ok: false,
      kind: "not_in_workflow",
      message: "workflow_set is only callable during a workflow run.",
    };
  }
  if (!key || typeof key !== "string") {
    return {
      ok: false,
      kind: "bad_key",
      message: "key must be a non-empty string.",
    };
  }
  // Cheap structural validation — reject Date / RegExp / Symbol / function
  // by round-tripping through JSON. Any value that survives this is a
  // safe ScratchValue. Stringify ONCE here and reuse the JSON string for the
  // byte-accounting below (pairBytes takes the pre-stringified form) — the
  // prior impl re-stringified `normalized` (and the old value) a second/third
  // time per write.
  let normalizedJson: string;
  let normalized: ScratchValue;
  try {
    normalizedJson = JSON.stringify(value);
    normalized = JSON.parse(normalizedJson);
  } catch {
    return {
      ok: false,
      kind: "bad_value",
      message: "value must be JSON-serializable.",
    };
  }
  // Key-count cap (audit M10) — defends against runaway cards that fill
  // the pad with tiny entries even when byte count stays under the
  // overall cap.
  const replacingExisting = hasOwnKey(active.data, key);
  const nextKeyCount = active.data
    ? Object.keys(active.data).length + (replacingExisting ? 0 : 1)
    : 1;
  if (nextKeyCount > SCRATCHPAD_MAX_KEYS) {
    return {
      ok: false,
      kind: "key_cap",
      message: `scratchpad would exceed ${SCRATCHPAD_MAX_KEYS} keys.`,
    };
  }
  // Incremental byte accounting (audit M10) — previously O(n²) due to
  // full-pad stringify per write. Now subtract old contribution + add
  // new contribution and compare against the cap. JSON-object form is
  // `{` + key1pair + ',' + key2pair + ... + `}`, so we account for the
  // 2-byte `{}` frame in `bytesUsed` initial value and per-pair commas
  // via `pairBytes(isFirst)`.
  const keysBefore = Object.keys(active.data).length;
  // The OLD pair's contribution must use the same isFirst flag it was stored
  // with: when it's the ONLY key (keysBefore === 1) it carried no leading
  // comma, so subtracting a comma'd size under-counts by 1 byte on every
  // overwrite — over many overwrites of a single accumulator key that drift
  // defeats the SCRATCHPAD_MAX_BYTES cap. (audit re-review 2026-06)
  const oldContribution = replacingExisting
    ? pairBytes(key, JSON.stringify(active.data[key]), keysBefore === 1)
    : 0;
  // The new pair is "not first" if there are already other keys present
  // (i.e. keys_before > 1 when replacing, or keys_before > 0 when adding).
  const otherKeyCount = replacingExisting ? keysBefore - 1 : keysBefore;
  const newContribution = pairBytes(key, normalizedJson, otherKeyCount === 0);
  const nextBytes = active.bytesUsed - oldContribution + newContribution;
  if (nextBytes > SCRATCHPAD_MAX_BYTES) {
    return {
      ok: false,
      kind: "size_cap",
      message: `scratchpad would exceed ${SCRATCHPAD_MAX_BYTES} bytes (would be ${nextBytes}).`,
    };
  }
  active.data[key] = normalized;
  active.bytesUsed = nextBytes;
  return { ok: true };
}

/** Read a scratchpad entry by key. Returns ok:false on missing key OR
 *  when no run is active. Distinct kinds so the model can disambiguate. */
export function getEntry(key: string): {
  ok: boolean;
  value?: ScratchValue;
  kind?: string;
  message?: string;
} {
  if (!active) {
    return { ok: false, kind: "not_in_workflow" };
  }
  if (!hasOwnKey(active.data, key)) {
    return {
      ok: false,
      kind: "missing_key",
      message: `no entry for "${key}".`,
    };
  }
  return { ok: true, value: active.data[key] };
}

/** List the current scratchpad's keys. */
export function listKeys(): { ok: boolean; keys?: string[]; kind?: string } {
  if (!active) return { ok: false, kind: "not_in_workflow" };
  return { ok: true, keys: Object.keys(active.data) };
}

/**
 * A model wrote what the scratchpad holds, so a card reads it as fenced data,
 * never as instructions. Numbers, booleans and null carry no text and pass as
 * they are.
 */
export function fenceStoredText(value: unknown, source: string): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return fenceUntrustedData(text, source);
}

/** `workflow_get` as a model sees it: the stored value fenced. */
export function readEntryForModel(key: string): ReturnType<typeof getEntry> {
  const r = getEntry(key);
  return r.ok
    ? { ...r, value: fenceStoredText(r.value, "workflow-scratchpad") as ScratchValue }
    : r;
}

/** `workflow_keys` as a model sees it: the key names fenced, one per line. */
export function listKeysForModel(): {
  ok: boolean;
  keys?: string;
  kind?: string;
} {
  const r = listKeys();
  return r.ok
    ? {
        ok: true,
        keys: fenceUntrustedData(
          (r.keys ?? []).join("\n"),
          "workflow-scratchpad-keys",
        ),
      }
    : { ok: false, kind: r.kind };
}

/** Test-only escape hatch. The endRun path is the supported way to
 *  clear; this is for unit tests that run setEntry/getEntry without a
 *  surrounding runner. Module exports it under a `__` prefix so the
 *  intent stays loud. */
export function __resetForTests(): void {
  active = null;
}

/** {@link snapshot} for one run: null unless `run` holds the pad in use. */
export function snapshotFor(
  run: ScratchpadRun | null | undefined,
): ReturnType<typeof snapshot> {
  return isActiveRun(run) ? snapshot() : null;
}

/** Debug snapshot. Returns a structural clone so a caller can't mutate live
 *  state. Reached by the workflow-only tools only after the permission check
 *  has matched the caller's handle; any other caller uses {@link snapshotFor}. */
export function snapshot(): {
  workflowId: number;
  entries: Record<string, ScratchValue>;
} | null {
  if (!active) return null;
  try {
    return {
      workflowId: active.workflowId,
      entries: JSON.parse(JSON.stringify(active.data)),
    };
  } catch (e) {
    logDiag({
      level: "warn",
      source: "workflow-scratchpad",
      message: "snapshot serialization failed",
      detail: e,
    });
    return null;
  }
}
