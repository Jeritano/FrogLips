import { useCallback, useEffect, useState } from "react";
import { useHardwareProfile } from "../../hooks/useHardwareProfile";
import type { PriceTable } from "../../lib/roundtable/cost";
import { localReloadWarning } from "../../lib/roundtable/local-seats";
import type { RoundtableConfig } from "../../lib/roundtable/types";
import { MIN_SEATS, type DraftSeat } from "./seats";
import type { TableSettings } from "./table-settings";
import type { ModelOption } from "./useModelOptions";

/** What the engine runs, from the editor's settings and the picked models. */
function buildRun(
  { topic, memoryMode, maxRounds, maxUsd }: TableSettings,
  picked: { seat: DraftSeat; option: ModelOption }[],
): { config: RoundtableConfig; prices: PriceTable } {
  const prices: PriceTable = {};
  for (const { seat, option } of picked) prices[seat.id] = option.price ?? null;
  const config: RoundtableConfig = {
    seats: picked.map(({ seat, option }) => ({
      id: seat.id,
      name: seat.name.trim() || "Speaker",
      color: seat.color,
      backend: option.backend,
      model: option.model,
      modelLabel: option.label,
      system: seat.system,
      temperature: seat.temperature,
      maxTokens: 512,
    })),
    topic: topic.trim(),
    turnControl: "round-robin",
    memoryMode,
    recentWindow: 6,
    stop: {
      // A stored value may be outside what the number box allows.
      maxRounds: Math.min(30, Math.max(1, Math.round(maxRounds))),
      maxTokens: null,
      maxUsd: maxUsd > 0 ? maxUsd : null,
    },
  };
  return { config, prices };
}

/**
 * The Start button: says what is missing, asks for a second click when the
 * picked models may not stay loaded together, and otherwise calls `launch`,
 * which returns false when a table is already running.
 */
export function useStartRun(
  settings: TableSettings,
  optionByKey: ReadonlyMap<string, ModelOption>,
  launch: (config: RoundtableConfig, prices: PriceTable) => boolean,
) {
  const { seats, topic } = settings;
  const { profile } = useHardwareProfile();
  const [setupErr, setSetupErr] = useState<string | null>(null);
  const [confirmLocal, setConfirmLocal] = useState(false);
  // What was missing may be there now.
  useEffect(() => setSetupErr(null), [settings]);
  // Another model on the table asks again; a new name or persona does not.
  const seatModelSig = seats.map((s) => s.optionKey).join(",");
  useEffect(() => setConfirmLocal(false), [seatModelSig]);

  const reloadWarning = localReloadWarning(
    seats.flatMap((s) => optionByKey.get(s.optionKey) ?? []),
    profile?.total_ram_gb,
  );

  const startRun = () => {
    setSetupErr(null);
    if (!topic.trim()) return setSetupErr("Enter a topic.");
    if (seats.length < MIN_SEATS)
      return setSetupErr("A roundtable needs at least 2 seats.");
    const picked: { seat: DraftSeat; option: ModelOption }[] = [];
    for (const seat of seats) {
      const option = optionByKey.get(seat.optionKey);
      if (!option) return setSetupErr(`Pick a model for "${seat.name}".`);
      picked.push({ seat, option });
    }

    // Models that cannot stay loaded together may time out while one loads
    // again. Two clicks, so a user who knows better can still go ahead.
    if (reloadWarning && !confirmLocal) {
      setConfirmLocal(true);
      return;
    }

    const { config, prices } = buildRun(settings, picked);
    if (launch(config, prices)) setConfirmLocal(false);
    else setSetupErr("A roundtable is already running.");
  };

  /** Drops the message and the half-given confirmation. */
  const reset = useCallback(() => {
    setSetupErr(null);
    setConfirmLocal(false);
  }, []);

  return {
    setupErr: confirmLocal ? "Click Start again to run anyway." : setupErr,
    reloadWarning,
    startRun,
    reset,
  };
}
