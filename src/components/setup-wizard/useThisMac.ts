import { useEffect, useState } from "react";
import { api } from "../../lib/tauri-api";

/** What the wizard needs to know about this Mac, read once on mount. */
export function useThisMac() {
  // Total RAM in GiB for the hardware-fit recommendation; null until known.
  const [ramGb, setRamGb] = useState<number | null>(null);
  // How many models are on disk already, any backend.
  const [existingModelsCount, setExistingModelsCount] = useState(0);
  useEffect(() => {
    void api
      .systemInfo()
      .then((s) => setRamGb(s.total_ram_gb))
      .catch(() => setRamGb(null));
  }, []);
  useEffect(() => {
    let cancelled = false;
    api
      .listAllModels()
      .then((m) => {
        if (cancelled) return;
        setExistingModelsCount((m.mlx?.length ?? 0) + (m.ollama?.length ?? 0));
      })
      .catch(() => {
        // Keep the count at 0: Next then waits for a download.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { ramGb, existingModelsCount };
}
