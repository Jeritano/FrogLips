import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileText } from "lucide-react";
import { api } from "../../lib/tauri-api";
import { useTwoClickConfirm } from "../../lib/use-two-click-confirm";
import type { RagCorpusInfo, RagIngestReport } from "../../types";
import { EmptyState } from "../EmptyState";
import { CorpusRow } from "./CorpusRow";

/** `set` with `name` added or removed. */
function withName(set: ReadonlySet<string>, name: string, on: boolean) {
  const next = new Set(set);
  if (on) next.add(name);
  else next.delete(name);
  return next;
}

interface Props {
  corpora: RagCorpusInfo[];
  /** Name → its source files changed since it was indexed. */
  stale: Record<string, boolean>;
  onError: (text: string | null) => void;
  onInfo: (text: string | null) => void;
  /** A corpus was indexed again. */
  onIndexed: (name: string) => Promise<void>;
  /** Read the list of corpora again. */
  refresh: () => Promise<void>;
}

/** The indexed folders, with re-ingest, keyword index and delete per row. */
export function CorpusList({
  corpora,
  stale,
  onError,
  onInfo,
  onIndexed,
  refresh,
}: Props) {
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
  // Tauri 2 webview disables window.confirm — use an inline two-click pattern
  // for corpus deletion so the destructive flow can't short-circuit silently.
  const deleteConfirm = useTwoClickConfirm();

  const handleDelete = useCallback(
    async (name: string) => {
      try {
        await api.ragDeleteCorpus(name);
        await refresh();
      } catch (e) {
        onError(`Delete failed: ${e}`);
      }
    },
    [refresh, onError],
  );

  // Manual re-ingest of an existing corpus from its stored root path and the
  // glob filter it was ingested with. Picks up source-file changes since the
  // last index; unchanged files take the backend copy-forward fast path (no
  // re-embed), so this is cheap when little changed. (The backend also
  // refreshes stale corpora on its daily maintenance pass.)
  const handleReingest = useCallback(
    async (name: string, root: string, glob?: string | null) => {
      setReingesting((s) => withName(s, name, true));
      onError(null);
      onInfo(null);
      try {
        const report: RagIngestReport = await api.ragIngestFolder(
          name,
          root,
          glob?.trim() || undefined,
        );
        onInfo(
          `Re-indexed '${name}': ${report.files_indexed}/${report.files_seen} files → ` +
            `${report.chunks_created} chunks in ${report.duration_ms} ms.`,
        );
        await onIndexed(name);
      } catch (e) {
        onError(`Re-ingest failed: ${e}`);
      } finally {
        setReingesting((s) => withName(s, name, false));
      }
    },
    [onIndexed, onError, onInfo],
  );

  // Rebuild ONLY the hybrid (BM25 keyword) index for a corpus from its already-
  // stored chunks — no file walk, no re-embed. This is the cheap path to give a
  // corpus that predates hybrid retrieval (or whose keyword leg got out of sync)
  // the fused dense+sparse search, without paying for a full re-ingest. A full
  // re-embed (e.g. after starting Ollama) is the separate "Re-ingest" button.
  const handleReindex = useCallback(async (name: string) => {
    setReindexing((s) => withName(s, name, true));
    onError(null);
    onInfo(null);
    try {
      const n = await invoke<number>("rag_rebuild_hybrid_index", { name });
      onInfo(`Rebuilt keyword index for '${name}' (${n} chunks).`);
    } catch (e) {
      onError(`Re-index failed: ${e}`);
    } finally {
      setReindexing((s) => withName(s, name, false));
    }
  }, [onError, onInfo]);

  return (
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
              <CorpusRow
                key={c.id}
                corpus={c}
                stale={stale[c.name] === true}
                reingesting={reingesting.has(c.name)}
                reindexing={reindexing.has(c.name)}
                deleteArmed={deleteConfirm.armed === c.name}
                onReingest={() =>
                  c.filter_known === false
                    ? setFilterAsk({ name: c.name, root: c.root_path, glob: "" })
                    : void handleReingest(c.name, c.root_path, c.glob)
                }
                onReindex={() => void handleReindex(c.name)}
                onDelete={() =>
                  deleteConfirm.request(c.name, (n) => {
                    void handleDelete(n);
                  })
                }
              />
            ))}
          </tbody>
        </table>
      )}
      {filterAsk && (
        <FilterAsk
          name={filterAsk.name}
          glob={filterAsk.glob}
          onGlob={(glob) => setFilterAsk({ ...filterAsk, glob })}
          onReingest={() => {
            setFilterAsk(null);
            void handleReingest(filterAsk.name, filterAsk.root, filterAsk.glob);
          }}
          onCancel={() => setFilterAsk(null)}
        />
      )}
    </div>
  );
}

/** Asks which files to index, for a corpus whose filter was never recorded. */
function FilterAsk({
  name,
  glob,
  onGlob,
  onReingest,
  onCancel,
}: {
  name: string;
  glob: string;
  onGlob: (glob: string) => void;
  onReingest: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="rag-filter-ask" data-testid="rag-filter-ask">
      <p className="settings-hint">
        The filter used for <strong>{name}</strong> was not recorded. Enter the
        glob it should use (for example <code>**/*.md</code>), or leave it blank
        to index the whole folder.
      </p>
      <input
        type="text"
        value={glob}
        placeholder="glob (blank = whole folder)"
        aria-label="Glob filter for re-ingest"
        data-testid="rag-filter-ask-glob"
        onChange={(e) => onGlob(e.target.value)}
      />
      <button
        type="button"
        data-testid="rag-filter-ask-go"
        onClick={onReingest}
      >
        Re-ingest
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
