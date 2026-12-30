import type { LlmpmServeStatus } from "../../types";
import { Button } from "../ui";

/** The model that is being served, where, and stopping it. */
export function ServingBanner({
  status,
  onStop,
}: {
  status: LlmpmServeStatus;
  onStop: () => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--space-2)",
        padding: "var(--space-2) var(--space-3)",
        background: "var(--green-bg)",
        borderBottom: "1px solid var(--green-border)",
        fontSize: "var(--fs-sm)",
      }}
      data-testid="llmpm-serving"
      role="status"
      aria-live="polite"
    >
      <span
        style={{
          color: "var(--green-fg)",
          fontWeight: "var(--fw-semibold)",
        }}
      >
        ● Serving
      </span>
      <span style={{ color: "var(--text)" }}>{status.repo}</span>
      <span style={{ color: "var(--text-3)" }}>{status.base_url}</span>
      <span style={{ flex: 1 }} />
      <Button size="sm" variant="danger" onClick={onStop}>
        Stop
      </Button>
    </div>
  );
}
