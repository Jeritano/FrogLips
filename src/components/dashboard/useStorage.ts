import { useCallback, useState } from "react";
import { api } from "../../lib/tauri-api";
import type { MaintenanceReport, MaintenanceStats } from "../../lib/tauri-api";

export type StorageMaintenance = ReturnType<typeof useStorage>;

/** The size of the database, read with `refresh`, and its maintenance: `run`
 *  tidies it up, or rewrites it to give disk space back. */
export function useStorage(onError: (text: string) => void) {
  const [stats, setStats] = useState<MaintenanceStats | null>(null);
  const [lastReport, setLastReport] = useState<MaintenanceReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmVacuum, setConfirmVacuum] = useState(false);

  const refresh = useCallback(() => {
    void api
      .dbMaintenanceStats()
      .then(setStats)
      .catch((e) => onError(`Could not read storage stats: ${e}`));
  }, [onError]);

  const run = useCallback(
    async (vacuum: boolean) => {
      setBusy(true);
      try {
        const report = vacuum
          ? await api.dbMaintenanceVacuum()
          : await api.dbMaintenanceRun();
        setLastReport(report);
        refresh();
      } catch (e) {
        onError(`${vacuum ? "VACUUM" : "Optimize"} failed: ${e}`);
      } finally {
        setBusy(false);
        setConfirmVacuum(false);
      }
    },
    [refresh, onError],
  );

  return {
    stats,
    lastReport,
    busy,
    confirmVacuum,
    setConfirmVacuum,
    refresh,
    run,
  };
}
