import type { MemoryMode } from "../../lib/roundtable/types";
import { PRESETS, type Preset } from "./presets";
import { newSeat, type DraftSeat } from "./seats";

/** Everything the editor sets: who sits at the table, about what, how long. */
export interface TableSettings {
  seats: DraftSeat[];
  topic: string;
  memoryMode: MemoryMode;
  maxRounds: number;
  /** 0 = no limit. */
  maxUsd: number;
}

/** A table the user keeps, stored on this Mac. */
export interface SavedTable extends TableSettings {
  id: string;
  name: string;
}

export function isSavedTableArray(v: unknown): v is SavedTable[] {
  return (
    Array.isArray(v) &&
    v.every(
      (t) =>
        t &&
        typeof t === "object" &&
        "id" in t &&
        "name" in t &&
        "seats" in t &&
        Array.isArray((t as SavedTable).seats),
    )
  );
}

export function settingsFromPreset(p: Preset): TableSettings {
  return {
    seats: p.personas.map((persona) => newSeat(persona)),
    topic: p.topic,
    memoryMode: "recent",
    maxRounds: p.maxRounds,
    maxUsd: 0.5,
  };
}

/** A new table starts as the first preset. */
export const defaultSettings = () => settingsFromPreset(PRESETS[0]);

export function sameSettings(a: TableSettings, b: TableSettings): boolean {
  const values = (s: TableSettings) =>
    JSON.stringify([s.seats, s.topic, s.memoryMode, s.maxRounds, s.maxUsd]);
  return values(a) === values(b);
}
