import { useCallback, useState } from "react";
import { CorpusList } from "./rag-panel/CorpusList";
import { CorpusSearch } from "./rag-panel/CorpusSearch";
import { IngestForm } from "./rag-panel/IngestForm";
import { useCorpora } from "./rag-panel/useCorpora";

/**
 * Project knowledge: index a local folder, manage what is indexed, and try a
 * search. Indexing reports no progress while it runs (a repo of 10,000 files
 * takes 5 to 20 s); the button says so and the result line follows.
 */
export function RagPanel() {
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const { corpora, stale, refresh, markFresh } = useCorpora(setErr);

  const handleIndexed = useCallback(
    async (name: string) => {
      markFresh(name);
      await refresh();
    },
    [markFresh, refresh],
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

      <IngestForm
        onError={setErr}
        onInfo={setInfo}
        onIndexed={handleIndexed}
      />
      <CorpusList
        corpora={corpora}
        stale={stale}
        onError={setErr}
        onInfo={setInfo}
        onIndexed={handleIndexed}
        refresh={refresh}
      />
      <CorpusSearch corpora={corpora} onError={setErr} />
    </div>
  );
}
