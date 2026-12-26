/* ── Settings an agent run started with, for resuming it later ──────────────
 *
 * A resumed run keeps the limits it started under: tools allowed by both the
 * original and the current settings, dry-run if either says so, and the same
 * workspace. Stored per machine, keyed by run id, capped so it cannot grow.
 */

import { intersectAllowlists } from "./agent-loop/allowlist";

export interface RunSettings {
  /** Tool allowlist in force; [] = unrestricted. */
  allowlist: string[];
  dryRun: boolean;
  presetId: string | null;
  presetName: string | null;
  workspace: string | null;
}

const KEY = "froglips.runSettings.v1";
const MAX_RUNS = 50;

function readAll(): Array<[string, RunSettings]> {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? (v as Array<[string, RunSettings]>) : [];
  } catch {
    return [];
  }
}

export function saveRunSettings(runId: string, s: RunSettings): void {
  const rows = readAll().filter(([id]) => id !== runId);
  rows.push([runId, s]);
  try {
    localStorage.setItem(KEY, JSON.stringify(rows.slice(-MAX_RUNS)));
  } catch {
    /* storage unavailable: resume falls back to the stricter merge below */
  }
}

export function loadRunSettings(runId: string): RunSettings | null {
  const hit = readAll().find(([id]) => id === runId);
  if (!hit) return null;
  const s = hit[1];
  if (!s || !Array.isArray(s.allowlist)) return null;
  return {
    allowlist: s.allowlist.filter((t): t is string => typeof t === "string"),
    dryRun: s.dryRun === true,
    presetId: typeof s.presetId === "string" ? s.presetId : null,
    presetName: typeof s.presetName === "string" ? s.presetName : null,
    workspace: typeof s.workspace === "string" ? s.workspace : null,
  };
}

export type ResumeMerge =
  | { ok: true; allowlist: string[]; dryRun: boolean }
  | { ok: false; reason: string };

/**
 * Combine the saved and current settings for a resume. Never wider than
 * either side: an allowlist is narrowed to the overlap ([] = unrestricted on
 * that side), dry-run sticks, and a changed workspace refuses the resume.
 */
export function mergeResumeSettings(
  saved: RunSettings | null,
  current: { allowlist: string[]; dryRun: boolean; workspace: string | null },
): ResumeMerge {
  if (!saved) {
    return { ok: true, allowlist: current.allowlist, dryRun: current.dryRun };
  }
  if ((saved.workspace ?? null) !== (current.workspace ?? null)) {
    return {
      ok: false,
      reason: `This run started in workspace ${saved.workspace ?? "(none)"}. Switch back to that workspace to resume it.`,
    };
  }
  let allowlist: string[];
  if (saved.allowlist.length === 0) allowlist = current.allowlist;
  else if (current.allowlist.length === 0) allowlist = saved.allowlist;
  else {
    allowlist = intersectAllowlists(saved.allowlist, current.allowlist) ?? [];
    if (allowlist.length === 0) {
      return {
        ok: false,
        reason:
          "No tool is allowed by both the run's original settings and your current ones, so it cannot resume.",
      };
    }
  }
  return { ok: true, allowlist, dryRun: saved.dryRun || current.dryRun };
}
