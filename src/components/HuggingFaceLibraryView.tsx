/**
 * Hugging Face model search, with the filters of huggingface.co/models. The
 * site applies every filter, so the count and further pages always match.
 *
 * Downloads, file lists and what is installed belong to ModelBrowser: a
 * download started here goes on when the user looks at another source.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Zap, Search, Check } from "lucide-react";
import { fmtBytesDecimal as fmtBytes, parseGgufQuant } from "../lib/format";
import { api, type HfFilterOptions } from "../lib/tauri-api";
import { Sidebar } from "./hf-library/Sidebar";
import { ModelCard } from "./hf-library/ModelCard";
import { EmptyState } from "./EmptyState";
import { FALLBACK_OPTIONS, SORT_OPTIONS } from "./hf-library/constants";
import {
  NO_FILTERS,
  loadPage,
  localGgufName,
  ollamaNameFor,
  toQuery,
  type HfFilters,
  type HfModel,
} from "./hf-library/loader";
import type {
  GgufDownloadProgress,
  GgufFile,
  OllamaPullProgress,
} from "../types";

/** An entry of a repo's file list. */
export interface HfTreeEntry {
  type: "file" | "directory";
  path: string;
  size?: number;
  oid?: string;
  lfs?: { size?: number; sha256?: string };
}

type FileList = HfTreeEntry[] | "loading" | { error: string };

export interface GgufContext {
  /** `.gguf` files on this Mac. */
  installed: GgufFile[];
  /** Repo id → its files; a repo in the map is open. */
  trees: Map<string, FileList>;
  /** `${repo}/${path}` of files being downloaded. */
  downloads: Set<string>;
  progress: Map<string, GgufDownloadProgress>;
  /** Repo or `gguf:${repo}/${file}` being removed. */
  deleting: string | null;
  onToggleRepo: (repoId: string) => void;
  onDownloadFile: (repo: string, path: string) => void;
  /** Asks twice (handled by the parent). */
  onDeleteFile: (repo: string, filename: string) => void;
}

export interface HuggingFaceLibraryViewProps {
  installedMlxIds: Set<string>;
  /** Names of the models Ollama has. */
  installedOllamaIds: Set<string>;
  /** Download a whole repo (MLX). */
  onPull: (id: string) => void;
  /** Have Ollama fetch `hf.co/…`. */
  onPullOllama: (name: string) => void;
  /** Stop a download by the id it was started with. */
  onStop: (id: string) => void;
  onRequestRemove: (id: string) => void;
  onOpenHf: (id: string) => void;
  /** Make a copy of the model without its refusals. */
  onAbliterate: (id: string) => void;
  pulling: string | null;
  pullProgress: OllamaPullProgress | null;
  done: Set<string>;
  errors: Map<string, string>;
  confirmDelete: string | null;
  gguf: GgufContext;
}

const SKELETON_COUNT = 6;

function filesSummary(tree: FileList | undefined): string | null {
  if (!Array.isArray(tree) || tree.length === 0) return null;
  const count = `${tree.length} file${tree.length === 1 ? "" : "s"}`;
  const sizes = tree.map(fileSize).filter((s) => s > 0);
  if (sizes.length === 0) return count;
  const [min, max] = [Math.min(...sizes), Math.max(...sizes)];
  return `${count} · ${min === max ? fmtBytes(min) : `${fmtBytes(min)}-${fmtBytes(max)}`}`;
}

const fileSize = (f: HfTreeEntry) => f.lfs?.size ?? f.size ?? 0;

const message = (e: unknown) =>
  String((e as { message?: string })?.message ?? e);

export function HuggingFaceLibraryView(props: HuggingFaceLibraryViewProps) {
  const [filters, setFilters] = useState<HfFilters>(NO_FILTERS);
  // Typed text; it joins the filters after a short pause.
  const [search, setSearch] = useState("");
  const [author, setAuthor] = useState("");
  const [options, setOptions] = useState<HfFilterOptions>(FALLBACK_OPTIONS);
  const [models, setModels] = useState<HfModel[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  /** Ends with the search it belongs to, along with its further pages. */
  const current = useRef<AbortController | null>(null);

  const change = useCallback(
    (n: Partial<HfFilters>) => setFilters((f) => ({ ...f, ...n })),
    [],
  );

  useEffect(() => {
    let gone = false;
    void api.hfFilterOptions().then(
      (o) => {
        if (gone || !o) return;
        const lists = Object.entries(o).filter(([, l]) => l.length > 0);
        setOptions({ ...FALLBACK_OPTIONS, ...Object.fromEntries(lists) });
      },
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    const t = window.setTimeout(
      () =>
        setFilters((f) =>
          f.search === search && f.author === author
            ? f
            : { ...f, search, author },
        ),
      300,
    );
    return () => window.clearTimeout(t);
  }, [search, author]);

  useEffect(() => {
    const ctrl = new AbortController();
    current.current = ctrl;
    setLoading(true);
    setLoadingMore(false);
    setErr(null);
    setTotal(null);
    void loadPage(filters, null, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return;
        setModels(r.models);
        setNext(r.next);
      })
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        // Models of the search before would look like an answer to this one.
        setModels([]);
        setNext(null);
        setErr(message(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    void api.hfCountModels(toQuery(filters), ctrl.signal).then(
      (n) => {
        if (!ctrl.signal.aborted) setTotal(n);
      },
      () => undefined,
    );
    return () => ctrl.abort();
  }, [filters, retry]);

  async function loadMore() {
    const ctrl = current.current;
    if (loadingMore || !next || !ctrl) return;
    setLoadingMore(true);
    setErr(null);
    try {
      const r = await loadPage(filters, next, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setModels((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...r.models.filter((m) => !seen.has(m.id))];
      });
      setNext(r.next);
    } catch (e) {
      if (!ctrl.signal.aborted) setErr(message(e));
    } finally {
      if (!ctrl.signal.aborted) setLoadingMore(false);
    }
  }

  const reset = useCallback((n: Partial<HfFilters>) => {
    setSearch("");
    setAuthor("");
    setFilters({ ...NO_FILTERS, ...n });
  }, []);
  const findVersions = useCallback(
    (id: string) => reset({ other: [`base_model:quantized:${id}`] }),
    [reset],
  );
  const filtered =
    JSON.stringify({ ...filters, sort: "" }) !== JSON.stringify(NO_FILTERS);

  return (
    <div className="hfl-root" data-testid="hfl-root">
      <Sidebar options={options} filters={filters} onChange={change} />

      <main className="hfl-main">
        <div className="hfl-toolbar">
          <div className="hfl-toolbar-title">
            Models ·{" "}
            <strong data-testid="hfl-total">
              {total !== null ? total.toLocaleString() : "—"}
            </strong>
          </div>
          <input
            type="text"
            className="hfl-name-filter"
            placeholder="Search Hugging Face"
            aria-label="Search Hugging Face"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-testid="model-search"
          />
          <input
            type="text"
            className="hfl-name-filter hfl-author"
            placeholder="Publisher"
            aria-label="Publisher"
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            data-testid="hfl-author"
          />
          <label
            className="hfl-inference-toggle"
            title="Only models an online service runs right now"
          >
            <input
              type="checkbox"
              checked={filters.inference}
              onChange={(e) => change({ inference: e.target.checked })}
              data-testid="hfl-inference-toggle"
            />
            <span className="hfl-bolt" aria-hidden>
              <Zap size={16} />
            </span>
            <span>Runs online</span>
          </label>
          <select
            className="hfl-sort"
            value={filters.sort}
            onChange={(e) => change({ sort: e.target.value })}
            aria-label="Sort"
            data-testid="hfl-sort"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                Sort: {o.label}
              </option>
            ))}
          </select>
          {filtered && (
            <button
              type="button"
              className="hfl-link"
              onClick={() => reset({ sort: filters.sort })}
              data-testid="hfl-clear"
            >
              Clear filters
            </button>
          )}
        </div>

        {err && (
          <div className="hfl-error">
            Failed to load: {err}
            <button
              type="button"
              className="hfl-link"
              style={{ marginLeft: 8 }}
              onClick={() => setRetry((t) => t + 1)}
            >
              Retry
            </button>
          </div>
        )}

        <div className="hfl-grid" data-testid="hfl-grid" aria-busy={loading}>
          {loading &&
            models.length === 0 &&
            Array.from({ length: SKELETON_COUNT }).map((_, i) => (
              <div
                key={`sk-${i}`}
                className="hfl-card hfl-skeleton"
                data-testid="hfl-skeleton"
                aria-hidden
              />
            ))}
          {!loading && models.length === 0 && !err && (
            <div className="hfl-empty">
              <EmptyState
                icon={<Search size={16} />}
                heading="No models match your filters"
                sub="A model must match every filter that is on. Turn some off, or clear them all."
              />
            </div>
          )}
          {models.map((m) => {
            const tree = props.gguf.trees.get(m.id);
            return (
              <ModelCard
                key={m.id}
                model={m}
                installed={props.installedMlxIds.has(m.id)}
                pulling={props.pulling === m.id}
                blocked={props.pulling !== null && props.pulling !== m.id}
                done={props.done.has(m.id)}
                err={props.errors.get(m.id)}
                onPull={props.onPull}
                onStop={props.onStop}
                onOpenHf={props.onOpenHf}
                onAbliterate={props.onAbliterate}
                onRemove={props.onRequestRemove}
                onFindVersions={findVersions}
                confirmDelete={props.confirmDelete}
                expanded={tree !== undefined}
                onToggleFiles={props.gguf.onToggleRepo}
                filesSummary={filesSummary(tree)}
              >
                {tree && <GgufFiles repo={m.id} tree={tree} view={props} />}
              </ModelCard>
            );
          })}
        </div>

        {models.length > 0 && next && (
          <div className="hfl-load-more">
            <button
              type="button"
              className="hfl-btn"
              onClick={() => void loadMore()}
              disabled={loadingMore || loading}
              data-testid="hfl-load-more"
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          </div>
        )}
      </main>
    </div>
  );
}

function GgufFiles({
  repo,
  tree,
  view,
}: {
  repo: string;
  tree: FileList;
  view: HuggingFaceLibraryViewProps;
}) {
  if (tree === "loading") {
    return (
      <div className="hfl-gguf-empty">
        <span className="mb-spinner" /> Loading files…
      </div>
    );
  }
  if (!Array.isArray(tree)) {
    return <div className="hfl-gguf-err">{tree.error}</div>;
  }
  if (tree.length === 0) {
    return (
      <div className="hfl-gguf-empty">This model has no .gguf files.</div>
    );
  }
  return (
    <>
      {tree.map((f) => (
        <GgufRow key={f.path} repo={repo} file={f} view={view} />
      ))}
    </>
  );
}

function GgufRow({
  repo,
  file,
  view,
}: {
  repo: string;
  file: HfTreeEntry;
  view: HuggingFaceLibraryViewProps;
}) {
  const ctx = view.gguf;
  const key = `${repo}/${file.path}`;
  const local = localGgufName(file.path);
  const delKey = `gguf:${repo}/${local}`;
  const size = fileSize(file);
  const quant = parseGgufQuant(file.path);
  const downloading = ctx.downloads.has(key);
  const onThisMac = ctx.installed.some(
    (x) => x.repo === repo && x.filename === local,
  );
  const prog = ctx.progress.get(key);
  const pct =
    prog && prog.total_bytes > 0
      ? Math.min(100, Math.round((prog.bytes_downloaded / prog.total_bytes) * 100))
      : null;
  const ollama = ollamaNameFor(repo, file.path, quant);
  const inOllama =
    ollama !== null &&
    (view.done.has(ollama) ||
      [...view.installedOllamaIds].some(
        (id) => id.toLowerCase() === ollama.toLowerCase(),
      ));
  const pulling = ollama !== null && view.pulling === ollama;
  const err = view.errors.get(key) ?? (ollama && view.errors.get(ollama));
  const status =
    pulling && view.pullProgress?.name === ollama
      ? view.pullProgress.status
      : null;

  return (
    <div className="hfl-gguf-file" data-testid={`gguf-file-${repo}-${file.path}`}>
      <div className="hfl-gguf-file-info">
        <div className="hfl-gguf-file-name">{file.path}</div>
        <div className="hfl-gguf-file-meta">
          {quant && <span className="hfl-gguf-quant">{quant}</span>}
          <span className="hfl-gguf-size">{size > 0 ? fmtBytes(size) : "—"}</span>
          {(onThisMac || inOllama) && (
            <span className="mb-tag mb-installed-tag">
              <Check size={12} />{" "}
              {inOllama ? "in Ollama" : "downloaded"}
            </span>
          )}
        </div>
        {status && <div className="hfl-gguf-progress">{status}</div>}
        {downloading && prog && (
          <div className="hfl-gguf-progress">
            {fmtBytes(prog.bytes_downloaded)}
            {pct !== null && ` / ${fmtBytes(prog.total_bytes)} · ${pct}%`}
          </div>
        )}
        {err && <div className="hfl-card-err">{err}</div>}
      </div>
      <div className="hfl-gguf-file-actions">
        {ollama && !inOllama && (
          <button
            type="button"
            className="hfl-btn"
            title={
              pulling ? "Stop this download" : "Download it into Ollama for chats and the agent"
            }
            onClick={() =>
              pulling ? view.onStop(ollama) : view.onPullOllama(ollama)
            }
            disabled={!pulling && view.pulling !== null}
            data-testid={`gguf-ollama-${repo}-${file.path}`}
          >
            {pulling ? "Stop" : "Get in Ollama"}
          </button>
        )}
        {onThisMac ? (
          <button
            type="button"
            className="hfl-btn hfl-btn-delete"
            onClick={() => ctx.onDeleteFile(repo, local)}
            disabled={ctx.deleting !== null}
          >
            {view.confirmDelete === delKey ? "Click again to confirm" : "Remove"}
          </button>
        ) : (
          <button
            type="button"
            className="hfl-btn"
            title={
              downloading
                ? "Stop this download"
                : "Save the file on this Mac for another program. To use the model in Froglips, choose Get in Ollama"
            }
            onClick={() =>
              downloading ? view.onStop(key) : ctx.onDownloadFile(repo, file.path)
            }
            data-testid={`gguf-download-${repo}-${file.path}`}
          >
            {downloading ? `Stop${pct !== null ? ` · ${pct}%` : ""}` : "Save file"}
          </button>
        )}
      </div>
    </div>
  );
}

export default HuggingFaceLibraryView;
