import { Button, Input, Spinner } from "../ui";
import type { useCatalogSearch } from "./useCatalogSearch";

/** The catalog search. A typed `org/model` can also be installed directly. */
export function SearchBar({
  catalog,
  isInstalled,
  busy,
  onInstall,
}: {
  catalog: ReturnType<typeof useCatalogSearch>;
  isInstalled: (repo: string) => boolean;
  /** An install or serve is running. */
  busy: boolean;
  onInstall: (repo: string) => void;
}) {
  const { query, setQuery, searching, search } = catalog;
  return (
    <div
      style={{
        display: "flex",
        gap: "var(--space-2)",
        padding: "var(--space-3)",
        borderBottom: "1px solid var(--border-subtle)",
        alignItems: "center",
      }}
    >
      <Input
        placeholder="Search HuggingFace GGUF models (or paste org/model)…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && search()}
        data-testid="llmpm-search-input"
      />
      <Button onClick={search} disabled={searching}>
        {searching ? <Spinner /> : "Search"}
      </Button>
      {query.includes("/") && !isInstalled(query.trim()) && (
        <Button
          variant="secondary"
          onClick={() => onInstall(query.trim())}
          disabled={busy}
        >
          Install pasted
        </Button>
      )}
    </div>
  );
}
