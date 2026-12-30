/**
 * Says that the crashed model server is being started again, which explains
 * the pause. The backend reports each try as "… restarting (attempt N/M)";
 * once it gives up, its error goes to the error bar instead.
 */
export function RestartNotice({
  lastError,
}: {
  lastError: string | null | undefined;
}) {
  if (!lastError || !/restarting \(attempt/i.test(lastError)) return null;
  return (
    <div
      className="backend-restart-notice"
      data-testid="backend-restart-notice"
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: 12,
        color: "var(--text-muted)",
        padding: "6px 8px",
        marginBottom: 6,
        background: "var(--surface)",
        border: "1px solid var(--border)",
        borderRadius: 6,
      }}
    >
      <span
        className="backend-restart-spinner"
        aria-hidden="true"
        style={{
          width: 12,
          height: 12,
          borderRadius: "50%",
          border: "2px solid var(--border)",
          borderTopColor: "var(--accent)",
          display: "inline-block",
          // `spin` is defined for the whole app in styles/panels.css.
          animation: "spin 0.8s linear infinite",
        }}
      />
      <span>Restarting model… {lastError}</span>
    </div>
  );
}
