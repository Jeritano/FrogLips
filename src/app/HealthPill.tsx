import { AlertTriangle } from "lucide-react";
import { useDegradedHealth } from "../hooks/useDegradedHealth";

/** Shown in the sidebar only while a part of the app is degraded or failed. */
export function HealthPill({
  onOpenDiagnostics,
}: {
  onOpenDiagnostics: () => void;
}) {
  const degraded = useDegradedHealth();
  if (degraded.length === 0) return null;
  return (
    <button
      type="button"
      className="health-degraded-pill"
      data-testid="health-degraded-pill"
      title={degraded
        .map((d) => `${d.name}: ${d.state} — ${d.reason}`)
        .join("\n")}
      aria-label={`${degraded.length} subsystem${
        degraded.length === 1 ? "" : "s"
      } degraded — open Diagnostics`}
      onClick={onOpenDiagnostics}
    >
      <AlertTriangle size={13} aria-hidden="true" /> Degraded
      {degraded.length > 1 ? ` (${degraded.length})` : ""}
    </button>
  );
}
