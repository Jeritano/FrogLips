import { Database, RefreshCw, X } from "lucide-react";
import { shortAge } from "../../lib/format";
import type { RagCorpusInfo } from "../../types";

interface Props {
  corpus: RagCorpusInfo;
  /** Its source files changed since it was indexed. */
  stale: boolean;
  /** It is being indexed again. */
  reingesting: boolean;
  /** Its keyword index is being rebuilt. */
  reindexing: boolean;
  /** Delete was clicked once; the next click deletes. */
  deleteArmed: boolean;
  onReingest: () => void;
  onReindex: () => void;
  onDelete: () => void;
}

/** One indexed folder and its buttons. */
export function CorpusRow({
  corpus: c,
  stale,
  reingesting,
  reindexing,
  deleteArmed,
  onReingest,
  onReindex,
  onDelete,
}: Props) {
  return (
    <tr data-testid={`rag-row-${c.name}`}>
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
        {stale && (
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
      <td className="rag-col-r">
        {c.updated_at ? shortAge(c.updated_at * 1000) : "—"}
      </td>
      <td className="rag-col-r">
        <button
          onClick={onReingest}
          disabled={reingesting}
          title={
            stale
              ? `${c.name} is stale — re-ingest from ${c.root_path} to pick up source changes`
              : `Re-ingest ${c.name} from ${c.root_path} (picks up source changes)`
          }
          aria-label={
            stale ? `Re-ingest stale corpus ${c.name}` : `Re-ingest ${c.name}`
          }
          data-testid={`rag-reingest-${c.name}`}
        >
          <RefreshCw size={14} />
        </button>
        <button
          onClick={onReindex}
          disabled={reindexing}
          title={`Rebuild ${c.name}'s keyword (hybrid) index from its stored chunks — no re-embed. Gives older corpora exact-identifier/error-code search.`}
          aria-label={`Rebuild hybrid index for ${c.name}`}
          data-testid={`rag-reindex-${c.name}`}
        >
          <Database size={14} />
        </button>
        <button
          onClick={onDelete}
          title={
            deleteArmed ? "Click again to confirm deletion" : "Delete corpus"
          }
          aria-label={
            deleteArmed
              ? `Click again to confirm deleting ${c.name}`
              : `Delete ${c.name}`
          }
        >
          {deleteArmed ? "Click again to confirm" : <X size={14} />}
        </button>
      </td>
    </tr>
  );
}
