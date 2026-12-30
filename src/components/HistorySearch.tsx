import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { api } from "../lib/tauri-api";
import { EmptyState } from "./EmptyState";
import { ShownText } from "./ShownText";
import type { FtsMessageHit } from "../types";

/*
 * Knowledge → History: full-text message search. It surfaces the
 * MESSAGE — BM25-ranked FTS5 hits with snippets — and clicking a hit opens
 * its conversation (via the App-level `froglips:open-conversation` event,
 * same pattern as the launchpad's navigate).
 */

const DEBOUNCE_MS = 250;
const LIMIT = 50;

/** Render an FTS snippet, highlighting the [bracketed] match terms; text
 *  reads in the order it is stored. */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/\[([^\]]*)\]/);
  return (
    <span className="history-hit-snippet">
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <mark key={i}>
            <ShownText text={p} />
          </mark>
        ) : (
          <span key={i}>
            <ShownText text={p} />
          </span>
        ),
      )}
    </span>
  );
}

export function HistorySearch() {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<FtsMessageHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);
  // The query the current hits answer.
  const [answered, setAnswered] = useState("");

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      seq.current++; // drop a pending or running search
      setBusy(false);
      setAnswered("");
      setHits([]);
      setErr(null);
      return;
    }
    const mySeq = ++seq.current;
    const t = setTimeout(() => {
      setBusy(true);
      api
        .searchMessagesFts(q, LIMIT)
        .then((rows) => {
          if (seq.current !== mySeq) return; // superseded
          setHits(rows);
          setAnswered(q);
          setErr(null);
        })
        .catch((e) => {
          if (seq.current !== mySeq) return;
          setErr(String(e));
        })
        .finally(() => {
          if (seq.current === mySeq) setBusy(false);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  return (
    <div className="history-search" data-testid="history-search">
      <div className="history-search-bar">
        <Search size={15} aria-hidden="true" />
        <input
          className="history-search-input"
          data-testid="history-search-input"
          placeholder="Search every message…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {busy && <span className="history-search-busy">…</span>}
      </div>
      {err && <div className="history-search-err">{err}</div>}
      {!query.trim() && (
        <EmptyState
          icon={<Search size={24} />}
          heading="Search your entire chat history"
          sub="Full-text, ranked by relevance — results land on the message, not just the conversation."
        />
      )}
      {query.trim() === answered && answered && hits.length === 0 && !err && (
        <EmptyState
          icon={<Search size={24} />}
          heading="No matches"
          sub="Try fewer or different words."
        />
      )}
      <div className="history-hits">
        {hits.map((h) => (
          <button
            key={h.message_id}
            type="button"
            className="history-hit"
            data-testid="history-hit"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent("froglips:open-conversation", {
                  detail: { id: h.conversation_id },
                }),
              )
            }
          >
            <span className="history-hit-meta">
              <span className="history-hit-title">
                <ShownText text={h.conversation_title} />
              </span>
              <span className="history-hit-role">{h.role}</span>
              <span className="history-hit-date">
                {new Date(h.created_at * 1000).toLocaleDateString()}
              </span>
            </span>
            <Snippet text={h.snippet} />
          </button>
        ))}
      </div>
    </div>
  );
}
