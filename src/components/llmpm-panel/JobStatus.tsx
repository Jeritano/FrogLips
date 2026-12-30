/** How far the running job is, or why the last one failed. */
export function JobStatus({
  progress,
  error,
}: {
  progress: string;
  error: string | null;
}) {
  return (
    <div
      style={{
        padding: "var(--space-2) var(--space-3)",
        borderTop: "1px solid var(--border-subtle)",
      }}
    >
      {progress && (
        <div
          style={{
            fontSize: "var(--fs-xs)",
            color: "var(--text-2)",
            fontFamily: "var(--mono)",
          }}
          data-testid="llmpm-progress"
        >
          {progress}
        </div>
      )}
      {error && (
        <div
          className="image-error-row"
          role="alert"
          data-testid="llmpm-error"
        >
          {error}
        </div>
      )}
    </div>
  );
}
