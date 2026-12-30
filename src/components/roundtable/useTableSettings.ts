import { useCallback, useMemo, useState } from "react";
import { usePersistedState } from "../../hooks/usePersistedState";
import type { MemoryMode } from "../../lib/roundtable/types";
import type { Preset } from "./presets";
import {
  isDraftSeatArray,
  MIN_SEATS,
  withAddedSeat,
  withPersonas,
  type DraftSeat,
} from "./seats";
import { defaultSettings, type TableSettings } from "./table-settings";

const isNumberFrom =
  (min: number) =>
  (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= min;
const isRounds = isNumberFrom(1);
const isBudget = isNumberFrom(0);

/** The settings in the editor. They outlive a restart of the app. */
export function useTableSettings() {
  const [initial] = useState(defaultSettings);
  const [seats, setSeats] = usePersistedState<DraftSeat[]>(
    "roundtable.seats",
    initial.seats,
    isDraftSeatArray,
  );
  const [topic, setTopic] = usePersistedState<string>(
    "roundtable.topic",
    initial.topic,
  );
  const [memoryMode, setMemoryMode] = usePersistedState<MemoryMode>(
    "roundtable.memory",
    initial.memoryMode,
  );
  const [maxRounds, setMaxRounds] = usePersistedState<number>(
    "roundtable.rounds",
    initial.maxRounds,
    isRounds,
  );
  const [maxUsd, setMaxUsd] = usePersistedState<number>(
    "roundtable.maxusd",
    initial.maxUsd,
    isBudget,
  );

  const settings = useMemo<TableSettings>(
    () => ({ seats, topic, memoryMode, maxRounds, maxUsd }),
    [seats, topic, memoryMode, maxRounds, maxUsd],
  );

  /** Puts another table's settings in the editor. */
  const load = useCallback(
    (s: TableSettings) => {
      setSeats(s.seats);
      setTopic(s.topic);
      setMemoryMode(s.memoryMode);
      setMaxRounds(s.maxRounds);
      setMaxUsd(s.maxUsd);
    },
    [setSeats, setTopic, setMemoryMode, setMaxRounds, setMaxUsd],
  );

  /** Changes some settings other than the seats. */
  const update = useCallback(
    (patch: Partial<Omit<TableSettings, "seats">>) => {
      if (patch.topic !== undefined) setTopic(patch.topic);
      if (patch.memoryMode !== undefined) setMemoryMode(patch.memoryMode);
      if (patch.maxRounds !== undefined) setMaxRounds(patch.maxRounds);
      if (patch.maxUsd !== undefined) setMaxUsd(patch.maxUsd);
    },
    [setTopic, setMemoryMode, setMaxRounds, setMaxUsd],
  );

  const updateSeat = useCallback(
    (id: string, patch: Partial<DraftSeat>) =>
      setSeats((s) => s.map((x) => (x.id === id ? { ...x, ...patch } : x))),
    [setSeats],
  );
  const removeSeat = useCallback(
    (id: string) =>
      setSeats((s) =>
        s.length <= MIN_SEATS ? s : s.filter((x) => x.id !== id),
      ),
    [setSeats],
  );
  const addSeat = useCallback(() => setSeats(withAddedSeat), [setSeats]);

  /** Takes over a preset's topic, rounds and personas; models stay picked. */
  const applyPreset = useCallback(
    (p: Preset) => {
      setTopic(p.topic);
      setMaxRounds(p.maxRounds);
      setSeats((cur) => withPersonas(cur, p.personas));
    },
    [setSeats, setTopic, setMaxRounds],
  );

  return { settings, load, update, updateSeat, removeSeat, addSeat, applyPreset };
}

export type TableDraft = ReturnType<typeof useTableSettings>;
