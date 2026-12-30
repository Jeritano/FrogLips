import { useCallback, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api } from "../../lib/tauri-api";
import type { RagCorpusInfo, RagHit } from "../../types";

interface Props {
  corpora: RagCorpusInfo[];
  onError: (text: string | null) => void;
}

/** Try a search over one corpus. Hidden while nothing is indexed. */
export function CorpusSearch({ corpora, onError }: Props) {
  const [picked, setPicked] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<RagHit[]>([]);
  // The corpus the currently-shown hits came from. Captured at search time so a
  // later pick can't make an "open" click target the wrong
  // corpus root (the backend joins the hit's relative path onto this corpus's
  // recorded root).
  const [hitsCorpus, setHitsCorpus] = useState("");
  const [searching, setSearching] = useState(false);
  // A corpus deleted since is no longer picked, and its hits can't be opened.
  const listed = (name: string) => corpora.some((c) => c.name === name);
  const searchCorpus = listed(picked) ? picked : "";
  const shownHits = listed(hitsCorpus) ? searchHits : [];

  const handleSearch = useCallback(async () => {
    const q = searchQuery.trim();
    const c = searchCorpus.trim();
    if (!q || !c) {
      onError("Pick a corpus and enter a query.");
      return;
    }
    setSearching(true);
    onError(null);
    try {
      const hits = await api.ragSearch(c, q, 5);
      setSearchHits(hits);
      setHitsCorpus(c);
    } catch (e) {
      onError(`Search failed: ${e}`);
      setSearchHits([]);
      setHitsCorpus("");
    } finally {
      setSearching(false);
    }
  }, [searchCorpus, searchQuery, onError]);

  // Open a hit's source file in the user's default app. The backend joins this
  // hit's stored relative path onto the corpus's own recorded root and refuses
  // anything escaping it — the webview supplies no absolute path.
  const handleOpenHit = useCallback(
    async (relPath: string) => {
      if (!hitsCorpus) return;
      onError(null);
      try {
        await api.ragOpenHit(hitsCorpus, relPath);
      } catch (e) {
        onError(`Open failed: ${e}`);
      }
    },
    [hitsCorpus, onError],
  );

  if (corpora.length === 0) return null;

  return (
    <div className="rag-search">
      <div className="rag-search-label">Try a search</div>
      <div className="rag-search-row">
        <select
          value={searchCorpus}
          onChange={(e) => setPicked(e.target.value)}
          className="rag-search-corpus"
          aria-label="Corpus to search"
        >
          <option value="">— pick —</option>
          {corpora.map((c) => (
            <option key={c.id} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          type="text"
          placeholder="Query"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="rag-search-query"
          data-testid="rag-query"
        />
        <button
          onClick={handleSearch}
          disabled={searching || !searchCorpus || !searchQuery.trim()}
          data-testid="rag-search-btn"
        >
          {searching ? "…" : "Search"}
        </button>
      </div>
      {shownHits.length > 0 && (
        <ol className="rag-hits">
          {shownHits.map((h, i) => (
            <li key={i}>
              <div className="rag-hit-path">
                <button
                  type="button"
                  className="rag-hit-open"
                  onClick={() => void handleOpenHit(h.path)}
                  title={`Open ${h.path} in Preview or your text editor`}
                  aria-label={`Open ${h.path}`}
                  data-testid={`rag-hit-open-${i}`}
                  // Looks like a file link, not like a button.
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: 0,
                    border: "none",
                    background: "none",
                    font: "inherit",
                    color: "inherit",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <ExternalLink size={12} />
                  <span className="rag-hit-path-text">{h.path}</span>
                </button>{" "}
                <span className="rag-hit-score">
                  ({h.score.toFixed(3)})
                </span>
              </div>
              <div className="rag-hit-snippet">{h.snippet}</div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
