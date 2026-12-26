import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { fmtBytesBinary as fmtBytes } from "../lib/format";
import { Database, ExternalLink, FileText, RefreshCw, X } from "lucide-react";
import { api } from "../lib/tauri-api";
import { EmptyState } from "./EmptyState";
import { useTwoClickConfirm } from "../lib/use-two-click-confirm";
import type { RagCorpusInfo, RagHit, RagIngestReport } from "../types";

/* ── RAG (project knowledge) settings pane ──────────────────────────────
 *
 * Lets the user index a local folder and inspect/delete existing corpora.
 * Indexing runs synchronously on the backend (no streaming progress yet — a
 * 10k-file repo takes 5–20s); the UI shows a spinner + final report.
 *
 * The folder is typed as a path or picked in the system folder window.
 */

function fmtAge(unix: number): string {
  if (!unix) return "—";
  const now = Math.floor(Date.now() / 1000);
  const diff = Math.max(0, now - unix);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/** `set` with `name` added or removed. */
function withName(set: ReadonlySet<string>, name: string, on: boolean) {
  const next = new Set(set);
  if (on) next.add(name);
  else next.delete(name);
  return next;
}

export function RagPanel() {
  const [corpora, setCorpora] = useState<RagCorpusInfo[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  // Per-corpus staleness, keyed by name. Loaded lazily AFTER the (cheap) list
  // call — `rag_list_corpora` deliberately omits staleness (computing it walks
  // every corpus root), so we fetch `rag_corpus_stale` once per corpus off the
  // render path. `undefined` = not yet known; the badge only shows on `true`.
  const [stale, setStale] = useState<Record<string, boolean>>({});

  // Ingest form
  const [draftName, setDraftName] = useState("");
  const [draftRoot, setDraftRoot] = useState("");
  const [draftGlob, setDraftGlob] = useState("");
  const [ingesting, setIngesting] = useState(false);
  // Corpora being re-ingested via their row buttons (so only those rows are
  // disabled, not the whole form).
  const [reingesting, setReingesting] = useState<ReadonlySet<string>>(
    new Set(),
  );
  // Corpus whose filter was never recorded: ask which filter to use before
  // re-ingesting, so a re-ingest never silently widens it to the whole folder.
  const [filterAsk, setFilterAsk] = useState<{
    name: string;
    root: string;
    glob: string;
  } | null>(null);
  // Corpora rebuilding their hybrid (keyword) index via the row button — a
  // separate state from re-ingest so the two row buttons work independently.
  const [reindexing, setReindexing] = useState<ReadonlySet<string>>(new Set());

  // Debug search
  const [searchCorpus, setSearchCorpus] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<RagHit[]>([]);
  // The corpus the currently-shown hits came from. Captured at search time so a
  // later edit to `searchCorpus` can't make an "open" click target the wrong
  // corpus root (the backend joins the hit's relative path onto this corpus's
  // recorded root).
  const [hitsCorpus, setHitsCorpus] = useState("");
  const [searching, setSearching] = useState(false);
  // Tauri 2 webview disables window.confirm — use an inline two-click pattern
  // for corpus deletion so the destructive flow can't short-circuit silently.
  const deleteConfirm = useTwoClickConfirm();

  const refresh = useCallback(async () => {
    try {
      const list = await api.ragListCorpora();
      setCorpora(Array.isArray(list) ? list : []);
      setErr(null);
    } catch (e) {
      setErr(String(e));
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Lazily resolve each corpus's staleness once the list lands. Runs off the
  // render path, one corpus at a time, and is fully best-effort: any failure
  // (e.g. the command not present on an older backend) leaves that corpus's
  // badge simply unshown rather than surfacing an error. A stable
  // corpora-names key keeps this from re-firing on unrelated state changes.
  const corpusNamesKey = corpora.map((c) => c.name).join("\u0000");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const next: Record<string, boolean> = {};
      for (const c of corpora) {
        try {
          // Invoke the command directly (rather than via the `api` wrapper) so
          // this panel stays self-contained; the canonical `api.ragCorpusStale`
          // binding lives in tauri-api.ts. The backend `rag_corpus_stale`
          // command does the cheap stat-only diff under the hood.
          next[c.name] = await invoke<boolean>("rag_corpus_stale", {
            name: c.name,
          });
        } catch {
          // Best-effort: leave this corpus's staleness unknown (no badge).
        }
        if (cancelled) return;
      }
      if (!cancelled) setStale(next);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corpusNamesKey]);

  async function chooseFolder() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { workspace_root } = await api.agentWorkspaceStatus();
      const folder = await open({
        directory: true,
        multiple: false,
        defaultPath: draftRoot.trim() || workspace_root || undefined,
        title: "Choose a folder to index",
      });
      if (typeof folder !== "string") return;
      setErr(null);
      setDraftRoot(folder);
      if (!draftName.trim()) setDraftName(folder.split("/").pop() ?? "");
    } catch (e) {
      setErr(`Could not open the folder window: ${String(e)}`);
    }
  }

  const handleIngest = useCallback(async () => {
    const name = draftName.trim();
    const root = draftRoot.trim();
    if (!name || !root) {
      setErr("Name and folder path are required.");
      return;
    }
    setIngesting(true);
    setErr(null);
    setInfo(null);
    try {
      const report: RagIngestReport = await api.ragIngestFolder(
        name,
        root,
        draftGlob.trim() || undefined,
      );
      setInfo(
        `Indexed '${name}': ${report.files_indexed}/${report.files_seen} files → ` +
          `${report.chunks_created} chunks (${fmtBytes(report.total_bytes, 1)}) ` +
          `in ${report.duration_ms} ms.`,
      );
      setDraftName("");
      setDraftRoot("");
      setDraftGlob("");
      // An existing name was just indexed again; the stale check only runs
      // when the list of names changes.
      setStale((s) => ({ ...s, [name]: false }));
      await refresh();
    } catch (e) {
      setErr(`Ingest failed: ${e}`);
    } finally {
      setIngesting(false);
    }
  }, [draftName, draftRoot, draftGlob, refresh]);

  const handleDelete = useCallback(
    async (name: string) => {
      try {
        await api.ragDeleteCorpus(name);
        await refresh();
      } catch (e) {
        setErr(`Delete failed: ${e}`);
      }
    },
    [refresh],
  );

  // Manual re-ingest of an existing corpus from its stored root path and the
  // glob filter it was ingested with. Picks up
  // source-file changes since the last index; unchanged files take the backend
  // copy-forward fast path (no re-embed), so this is cheap when little changed.
  // (A backend also auto-refreshes stale corpora on its daily maintenance pass;
  // this button is the on-demand path.)
  const handleReingest = useCallback(
    async (name: string, root: string, glob?: string | null) => {
      setReingesting((s) => withName(s, name, true));
      setErr(null);
      setInfo(null);
      try {
        const report: RagIngestReport = await api.ragIngestFolder(
          name,
          root,
          glob?.trim() || undefined,
        );
        setInfo(
          `Re-indexed '${name}': ${report.files_indexed}/${report.files_seen} files → ` +
            `${report.chunks_created} chunks in ${report.duration_ms} ms.`,
        );
        // Freshly re-ingested → no longer stale. Clear optimistically; the
        // corpus-names key is unchanged so the lazy effect won't re-fire.
        setStale((s) => ({ ...s, [name]: false }));
        await refresh();
      } catch (e) {
        setErr(`Re-ingest failed: ${e}`);
      } finally {
        setReingesting((s) => withName(s, name, false));
      }
    },
    [refresh],
  );

  // Rebuild ONLY the hybrid (BM25 keyword) index for a corpus from its already-
  // stored chunks — no file walk, no re-embed. This is the cheap path to give a
  // corpus that predates hybrid retrieval (or whose keyword leg got out of sync)
  // the fused dense+sparse search, without paying for a full re-ingest. A full
  // re-embed (e.g. after starting Ollama) is the separate "Re-ingest" button.
  const handleReindex = useCallback(async (name: string) => {
    setReindexing((s) => withName(s, name, true));
    setErr(null);
    setInfo(null);
    try {
      const n = await invoke<number>("rag_rebuild_hybrid_index", { name });
      setInfo(`Rebuilt keyword index for '${name}' (${n} chunks).`);
    } catch (e) {
      setErr(`Re-index failed: ${e}`);
    } finally {
      setReindexing((s) => withName(s, name, false));
    }
  }, []);

  const handleSearch = useCallback(async () => {
    const q = searchQuery.trim();
    const c = searchCorpus.trim();
    if (!q || !c) {
      setErr("Pick a corpus and enter a query.");
      return;
    }
    setSearching(true);
    setErr(null);
    try {
      const hits = await api.ragSearch(c, q, 5);
      setSearchHits(hits);
      setHitsCorpus(c);
    } catch (e) {
      setErr(`Search failed: ${e}`);
      setSearchHits([]);
      setHitsCorpus("");
    } finally {
      setSearching(false);
    }
  }, [searchCorpus, searchQuery]);

  // Open a hit's source file in the user's default app. The backend joins this
  // hit's stored relative path onto the corpus's own recorded root and refuses
  // anything escaping it — the webview supplies no absolute path.
  const handleOpenHit = useCallback(
    async (relPath: string) => {
      if (!hitsCorpus) return;
      setErr(null);
      try {
        await api.ragOpenHit(hitsCorpus, relPath);
      } catch (e) {
        setErr(`Open failed: ${e}`);
      }
    },
    [hitsCorpus],
  );

  return (
    <div className="rag-panel" data-testid="rag-panel">
      {err && (
        <div role="alert" className="rag-msg rag-msg-err">
          {err}
        </div>
      )}
      {info && (
        <div className="rag-msg rag-msg-info" role="status">
          {info}
        </div>
      )}

      {/* Ingest form */}
      <div className="rag-ingest-form">
        <input
          type="text"
          placeholder="Corpus name (e.g. my-project)"
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          disabled={ingesting}
          data-testid="rag-name"
        />
        <div className="rag-folder-row">
          <input
            type="text"
            placeholder="Absolute folder path (e.g. /Users/me/Code/my-project)"
            value={draftRoot}
            onChange={(e) => setDraftRoot(e.target.value)}
            disabled={ingesting}
            data-testid="rag-root"
          />
          <button
            type="button"
            onClick={() => void chooseFolder()}
            disabled={ingesting}
            data-testid="rag-choose-folder"
          >
            Choose folder…
          </button>
        </div>
        <input
          type="text"
          placeholder="Optional glob filter (e.g. **/*.{ts,tsx})"
          value={draftGlob}
          onChange={(e) => setDraftGlob(e.target.value)}
          disabled={ingesting}
        />
        <button
          onClick={handleIngest}
          disabled={ingesting || !draftName.trim() || !draftRoot.trim()}
          data-testid="rag-ingest"
        >
          {ingesting ? "Indexing…" : "Ingest folder"}
        </button>
      </div>

      {/* Corpora list */}
      <div className="rag-corpora">
        {corpora.length === 0 ? (
          <EmptyState
            icon={<FileText size={24} />}
            heading="No corpora indexed yet"
            sub="Add a folder above to let the agent search it via search_project_knowledge."
          />
        ) : (
          <table className="rag-table">
            <thead>
              <tr>
                <th className="rag-col-l">Name</th>
                <th className="rag-col-r">Chunks</th>
                <th className="rag-col-r">Updated</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {corpora.map((c) => (
                <tr key={c.id} data-testid={`rag-row-${c.name}`}>
                  <td title={c.root_path}>
                    {c.name}
                    {c.filter_known === false ? (
                      <span
                        className="rag-filter"
                        data-testid={`rag-filter-${c.name}`}
                        title="This corpus was indexed before filters were recorded. It is not refreshed automatically; re-ingest it once to set its filter."
                      >
                        {" "}
                        · filter not recorded
                      </span>
                    ) : c.glob ? (
                      <span
                        className="rag-filter"
                        data-testid={`rag-filter-${c.name}`}
                        title="Only files matching this filter are indexed"
                      >
                        {" "}
                        · <code>{c.glob}</code>
                      </span>
                    ) : null}
                    {stale[c.name] && (
                      <span
                        className="rag-stale-badge"
                        data-testid={`rag-stale-${c.name}`}
                        title="Source files changed since the last index — re-ingest to pick up the changes."
                      >
                        Stale
                      </span>
                    )}
                  </td>
                  <td className="rag-col-r">{c.chunk_count}</td>
                  <td className="rag-col-r">{fmtAge(c.updated_at)}</td>
                  <td className="rag-col-r">
                    <button
                      onClick={() =>
                        c.filter_known === false
                          ? setFilterAsk({
                              name: c.name,
                              root: c.root_path,
                              glob: "",
                            })
                          : void handleReingest(c.name, c.root_path, c.glob)
                      }
                      disabled={reingesting.has(c.name)}
                      title={
                        stale[c.name]
                          ? `${c.name} is stale — re-ingest from ${c.root_path} to pick up source changes`
                          : `Re-ingest ${c.name} from ${c.root_path} (picks up source changes)`
                      }
                      aria-label={
                        stale[c.name]
                          ? `Re-ingest stale corpus ${c.name}`
                          : `Re-ingest ${c.name}`
                      }
                      data-testid={`rag-reingest-${c.name}`}
                    >
                      <RefreshCw size={14} />
                    </button>
                    <button
                      onClick={() => void handleReindex(c.name)}
                      disabled={reindexing.has(c.name)}
                      title={`Rebuild ${c.name}'s keyword (hybrid) index from its stored chunks — no re-embed. Gives older corpora exact-identifier/error-code search.`}
                      aria-label={`Rebuild hybrid index for ${c.name}`}
                      data-testid={`rag-reindex-${c.name}`}
                    >
                      <Database size={14} />
                    </button>
                    <button
                      onClick={() =>
                        deleteConfirm.request(c.name, (n) => {
                          void handleDelete(n);
                        })
                      }
                      title={
                        deleteConfirm.armed === c.name
                          ? "Click again to confirm deletion"
                          : "Delete corpus"
                      }
                      aria-label={
                        deleteConfirm.armed === c.name
                          ? `Click again to confirm deleting ${c.name}`
                          : `Delete ${c.name}`
                      }
                    >
                      {deleteConfirm.armed === c.name ? (
                        "Click again to confirm"
                      ) : (
                        <X size={14} />
                      )}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {filterAsk && (
          <div className="rag-filter-ask" data-testid="rag-filter-ask">
            <p className="settings-hint">
              The filter used for <strong>{filterAsk.name}</strong> was not
              recorded. Enter the glob it should use (for example{" "}
              <code>**/*.md</code>), or leave it blank to index the whole
              folder.
            </p>
            <input
              type="text"
              value={filterAsk.glob}
              placeholder="glob (blank = whole folder)"
              aria-label="Glob filter for re-ingest"
              data-testid="rag-filter-ask-glob"
              onChange={(e) =>
                setFilterAsk({ ...filterAsk, glob: e.target.value })
              }
            />
            <button
              type="button"
              data-testid="rag-filter-ask-go"
              onClick={() => {
                const a = filterAsk;
                setFilterAsk(null);
                void handleReingest(a.name, a.root, a.glob);
              }}
            >
              Re-ingest
            </button>
            <button type="button" onClick={() => setFilterAsk(null)}>
              Cancel
            </button>
          </div>
        )}
      </div>

      {/* Debug search */}
      {corpora.length > 0 && (
        <div className="rag-search">
          <div className="rag-search-label">Try a search</div>
          <div className="rag-search-row">
            <select
              value={searchCorpus}
              onChange={(e) => setSearchCorpus(e.target.value)}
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
          {searchHits.length > 0 && (
            <ol className="rag-hits">
              {searchHits.map((h, i) => (
                <li key={i}>
                  <div className="rag-hit-path">
                    <button
                      type="button"
                      className="rag-hit-open"
                      onClick={() => void handleOpenHit(h.path)}
                      title={`Open ${h.path} in Preview or your text editor`}
                      aria-label={`Open ${h.path}`}
                      data-testid={`rag-hit-open-${i}`}
                      // Inline reset keeps the path looking like a clickable
                      // file link without owning components.css this wave; a
                      // `.rag-hit-open` class is still exposed for later
                      // theming / e2e selection.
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
      )}
    </div>
  );
}
