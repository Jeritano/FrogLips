import { Button } from "../ui";

/** Every installed model, whether or not the search shows it. */
export function InstalledModels({
  installed,
  servedRepo,
  busyRepo,
  onServe,
}: {
  installed: { repo: string; backend: string }[];
  servedRepo: string | null | undefined;
  /** The model of the running install or serve. */
  busyRepo: string | null;
  onServe: (repo: string) => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "var(--space-2)",
        padding: "var(--space-2) var(--space-3)",
        borderBottom: "1px solid var(--border-subtle)",
        fontSize: "var(--fs-sm)",
        maxHeight: 120,
        overflowY: "auto",
      }}
      data-testid="llmpm-installed"
    >
      <span style={{ color: "var(--text-3)" }}>Installed:</span>
      {installed.map(({ repo }) => (
        <Button
          key={repo}
          size="sm"
          variant="secondary"
          onClick={() => onServe(repo)}
          disabled={busyRepo !== null || servedRepo === repo}
          aria-busy={busyRepo === repo}
        >
          {servedRepo === repo
            ? `Serving ${repo}`
            : busyRepo === repo
              ? `Starting ${repo}…`
              : `Serve ${repo}`}
        </Button>
      ))}
    </div>
  );
}
