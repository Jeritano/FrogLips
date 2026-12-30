import { useRamPressure } from "../hooks/useRamPressure";

/** Shown in the header only while macOS reports memory pressure. */
export function RamChip() {
  const ramPressure = useRamPressure();
  if (ramPressure < 2) return null;
  return (
    <span
      className={`ram-chip${ramPressure >= 4 ? " critical" : ""}`}
      title={
        ramPressure >= 4
          ? "Memory pressure CRITICAL — macOS is swapping; unload a model or close apps before decode speed collapses."
          : "Memory pressure elevated — consider unloading an idle model."
      }
      data-testid="ram-chip"
    >
      RAM {ramPressure >= 4 ? "critical" : "high"}
    </span>
  );
}
