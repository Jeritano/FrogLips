import { useEffect, useRef, useState } from "react";
import { Download, Tag, Clock, Trash2, Check } from "lucide-react";
import { api } from "../lib/tauri-api";
import { resolveCloudPullId } from "../lib/cloud-tags";
import type {
  ModelEntry,
  OllamaLibraryEntry,
  OllamaPullProgress,
  OllamaTag,
} from "../types";

/* ── color palette ──────────────────────────────────────────────────────
   Matches the colored chips on ollama.com/library:
     vision  → orange
     tools   → blue
     thinking→ purple
     audio   → teal
     cloud   → green
     embedding → yellow
     size    → slate
   Background is the color at ~22% opacity, foreground at 100%. */
export const CAP_COLORS: Record<string, string> = {
  vision: "#f97316",
  tools: "#3b82f6",
  thinking: "#a855f7",
  audio: "#06b6d4",
  cloud: "#22c55e",
  embedding: "#eab308",
};
const SIZE_COLOR = "#475569";

/** Shown until the site's own list of filters has loaded. */
const FILTERS = ["local", "cloud", "vision", "tools", "thinking", "embedding"];

interface OllamaLibraryViewProps {
  /** Locally-installed Ollama models — drives the Installed/Remove badge. */
  installedOllama: ModelEntry[];
  /** Trigger a pull for `name` via the parent's existing flow. */
  pull: (name: string) => void;
  /** Trigger a remove (two-click confirm) via the parent. */
  requestRemove: (name: string) => void;
  /** Set of model id currently being pulled (parent state). */
  pulling: string | null;
  /** Live progress for the in-flight pull (matches the active card by name). */
  pullProgress?: OllamaPullProgress | null;
  /** Set of model id currently being deleted. */
  deleting: string | null;
  /** Set of model ids that finished pulling this session. */
  done: Set<string>;
  /** Map of model id → error message from a failed pull/remove. */
  errors: Map<string, string>;
  /** id currently armed for two-click delete confirm. */
  confirmDelete: string | null;
  /** Stop the running pull. */
  onStop: (name: string) => void;
  /** Shown when ollama.com can't be reached. */
  fallback: {
    id: string;
    label: string;
    desc: string;
    tags: string[];
    size: string;
  }[];
  /** Text of the search box in the header. */
  query: string;
}

/**
 * Convert raw pull count to a short string: 587_400 → "587.4K", 1_200_000 → "1.2M".
 * Mirrors ollama.com's own display. Single-source-of-truth for the metadata row.
 */
function fmtPulls(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** Build a chip with the colored-pill look from the screenshot. */
function CapChip({ label }: { label: string }) {
  const color = CAP_COLORS[label.toLowerCase()] ?? "#6b7280";
  return (
    <span
      className="mb-tag mb-ollama-cap"
      style={{ background: `${color}38`, color }}
      data-testid="ollama-cap-chip"
    >
      {label}
    </span>
  );
}

function SizeChip({ label }: { label: string }) {
  return (
    <span
      className="mb-tag mb-ollama-size"
      style={{ background: `${SIZE_COLOR}38`, color: "#cbd5e1" }}
    >
      {label}
    </span>
  );
}

/** Skeleton placeholder while the scrape is in flight. */
function SkeletonCard() {
  return (
    <div className="mb-card mb-ollama-card mb-ollama-skel" aria-busy="true">
      <div className="mb-card-info">
        <div
          className="mb-ollama-skel-line"
          style={{ width: "32%", height: 14 }}
        />
        <div
          className="mb-ollama-skel-line"
          style={{ width: "92%", height: 10, marginTop: 8 }}
        />
        <div
          className="mb-ollama-skel-line"
          style={{ width: "78%", height: 10, marginTop: 4 }}
        />
        <div
          className="mb-ollama-skel-line"
          style={{ width: "40%", height: 10, marginTop: 10 }}
        />
      </div>
    </div>
  );
}

/** Model search on ollama.com, with the site's own filters, order and pages,
 *  and every version of each model. Pulls and removals belong to the parent. */
export function OllamaLibraryView(props: OllamaLibraryViewProps) {
  const { fallback, query } = props;
  const [models, setModels] = useState<OllamaLibraryEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [offered, setOffered] = useState(FILTERS);
  const [abilities, setAbilities] = useState<string[]>([]);
  const [newest, setNewest] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Why the list is the built-in one, or why more didn't load. */
  const [err, setErr] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [retry, setRetry] = useState(0);
  /** Counts searches, so an answer to an earlier one is dropped. */
  const search = useRef(0);

  // Wait for a pause in typing; the first list loads at once.
  const [words, setWords] = useState(query);
  useEffect(() => {
    const t = window.setTimeout(() => setWords(query), 300);
    return () => window.clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const mine = ++search.current;
    setLoading(true);
    setLoadingMore(false);
    setErr(null);
    void api
      .ollamaSearch({ search: words, capabilities: abilities, newest })
      .then((page) => {
        if (search.current !== mine) return;
        setModels(page.models);
        setNext(page.next);
        setOffline(false);
        if (page.filters.length > 0) setOffered(page.filters);
      })
      .catch((e: unknown) => {
        if (search.current !== mine) return;
        const w = words.trim().toLowerCase();
        setModels(
          synthesizeFromFallback(fallback).filter(
            (m) =>
              abilities.every((a) => m.capabilities.includes(a)) &&
              `${m.name} ${m.description}`.toLowerCase().includes(w),
          ),
        );
        setNext(null);
        setOffline(true);
        setErr(String(e));
      })
      .finally(() => {
        if (search.current === mine) setLoading(false);
      });
    // `fallback` is a constant of the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words, abilities, newest, retry]);
  useEffect(
    () => () => {
      search.current++;
    },
    [],
  );

  async function loadMore() {
    if (next === null || loadingMore) return;
    const mine = search.current;
    setLoadingMore(true);
    setErr(null);
    try {
      const page = await api.ollamaSearch({
        search: words,
        capabilities: abilities,
        newest,
        page: next,
      });
      if (search.current !== mine) return;
      setModels((prev) => {
        const seen = new Set(prev.map((m) => m.name));
        return [...prev, ...page.models.filter((m) => !seen.has(m.name))];
      });
      setNext(page.next);
    } catch (e) {
      if (search.current === mine) setErr(String(e));
    } finally {
      if (search.current === mine) setLoadingMore(false);
    }
  }

  return (
    <div className="mb-ollama-view" data-testid="ollama-library-view">
      <div className="mb-ollama-toolbar">
        <div
          className="mb-ollama-chips"
          role="group"
          aria-label="Filter by ability"
        >
          {offered.map((key) => {
            const active = abilities.includes(key);
            const color = CAP_COLORS[key] ?? "#6b7280";
            return (
              <button
                key={key}
                type="button"
                className={`mb-ollama-chip ${active ? "active" : ""}`}
                onClick={() =>
                  setAbilities((a) =>
                    active ? a.filter((x) => x !== key) : [...a, key],
                  )
                }
                style={
                  active
                    ? {
                        background: `${color}33`,
                        color,
                        borderColor: `${color}88`,
                      }
                    : undefined
                }
                aria-pressed={active}
                data-testid={`filter-chip-${key}`}
              >
                {key.charAt(0).toUpperCase() + key.slice(1)}
              </button>
            );
          })}
        </div>
        <select
          className="mb-ollama-sort"
          value={newest ? "newest" : "popular"}
          onChange={(e) => setNewest(e.target.value === "newest")}
          aria-label="Sort"
          data-testid="ollama-sort"
        >
          <option value="popular">Popular</option>
          <option value="newest">Newest</option>
        </select>
      </div>

      {err && (
        <div className="mb-ollama-banner" role="status">
          {offline
            ? `Couldn't search ollama.com, so this is the built-in list. ${err}`
            : err}{" "}
          {offline && (
            <button
              type="button"
              className="hfl-link"
              onClick={() => setRetry((n) => n + 1)}
            >
              Retry
            </button>
          )}
        </div>
      )}

      {loading &&
        models.length === 0 &&
        Array.from({ length: 8 }, (_, i) => <SkeletonCard key={`skel-${i}`} />)}
      {!loading && models.length === 0 && (
        <div className="mb-empty">No models match your search.</div>
      )}
      {models.map((entry) => (
        <ModelRow key={entry.name} entry={entry} offline={offline} view={props} />
      ))}
      {models.length > 0 && next !== null && (
        <div className="hfl-load-more">
          <button
            type="button"
            className="hfl-btn"
            onClick={() => void loadMore()}
            disabled={loadingMore || loading}
            data-testid="ollama-load-more"
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}

/** Ollama lists `gemma4` as `gemma4:latest` once it is on this Mac. */
const withTag = (name: string) => (name.includes(":") ? name : `${name}:latest`);

function ModelRow({
  entry,
  offline,
  view,
}: {
  entry: OllamaLibraryEntry;
  offline: boolean;
  view: OllamaLibraryViewProps;
}) {
  const [tags, setTags] = useState<OllamaTag[] | "loading" | string | null>(
    null,
  );
  const { installedOllama, pulling, errors } = view;
  // No size and no count of versions means Ollama only runs it on its servers.
  const cloudOnly =
    entry.capabilities.includes("cloud") &&
    entry.sizes.length === 0 &&
    entry.tag_count === 0;
  const pullId =
    offline && entry.capabilities.includes("cloud")
      ? resolveCloudPullId(entry.name, entry.sizes)
      : entry.name;
  // A built-in list entry names one size (`qwen3:8b`), so only that tag is
  // this card's; a search result names the whole family.
  const isMine = (id: string) =>
    entry.name.includes(":")
      ? id === pullId || withTag(id) === entry.name
      : id.split(":")[0] === entry.name;
  const installed = installedOllama.filter((m) => isMine(m.id));
  const mine = pulling !== null && isMine(pulling);
  const progress =
    mine && view.pullProgress?.name === pulling ? view.pullProgress : null;
  const err = [...errors].find(([id]) => isMine(id))?.[1];

  function toggleVersions() {
    if (tags !== null) {
      setTags(null);
      return;
    }
    setTags("loading");
    api.ollamaTags(entry.name).then(setTags, (e: unknown) => setTags(String(e)));
  }

  return (
    <article
      className={`mb-card mb-ollama-card ${installed.length > 0 ? "installed" : ""}`}
      data-testid="ollama-library-card"
    >
      <div className="mb-card-info">
        <h2 className="mb-ollama-name">{entry.name}</h2>
        {entry.description && (
          <p className="mb-ollama-desc">{entry.description}</p>
        )}
        <div className="mb-ollama-chiprow">
          {entry.capabilities.map((c) => (
            <CapChip key={`cap-${c}`} label={c} />
          ))}
          {entry.sizes.map((s) => (
            <SizeChip key={`size-${s}`} label={s} />
          ))}
        </div>
        <div className="mb-ollama-meta">
          {entry.pulls > 0 && (
            <span>
              <Download size={12} /> {fmtPulls(entry.pulls)} downloads
            </span>
          )}
          {entry.tag_count > 0 && (
            <span>
              <Tag size={12} /> {entry.tag_count} version
              {entry.tag_count === 1 ? "" : "s"}
            </span>
          )}
          {entry.updated_relative && (
            <span>
              <Clock size={12} /> Updated {entry.updated_relative}
            </span>
          )}
        </div>
        {err && <div className="mb-card-err">{err}</div>}
        {mine && (
          <div className="mb-pull-progress">
            <div className="mb-pull-track">
              <div
                className={`mb-pull-fill${progress?.percent == null ? " indeterminate" : ""}`}
                style={
                  progress?.percent != null
                    ? { width: `${progress.percent}%` }
                    : undefined
                }
              />
            </div>
            <div className="mb-pull-status">
              {progress?.status ?? `Starting ${pulling}…`}
            </div>
          </div>
        )}
        {tags !== null && (
          <div className="hfl-card-gguf-files" data-testid="ollama-versions">
            {tags === "loading" ? (
              <div className="hfl-gguf-empty">
                <span className="mb-spinner" /> Loading versions…
              </div>
            ) : typeof tags === "string" ? (
              <div className="hfl-gguf-err">{tags}</div>
            ) : (
              tags.map((t) => <VersionRow key={t.name} tag={t} view={view} />)
            )}
          </div>
        )}
      </div>
      <div className="mb-card-actions">
        {mine ? (
          <button
            className="mb-delete-btn"
            onClick={() => view.onStop(pulling)}
            data-testid="ollama-stop-btn"
          >
            <span className="mb-spinner" /> Stop
          </button>
        ) : installed.length === 1 ? (
          <RemoveButton id={installed[0].id} view={view} />
        ) : (
          installed.length === 0 &&
          (!cloudOnly || offline) && (
            <button
              className={`mb-pull-btn ${view.done.has(pullId) ? "done" : ""}`}
              onClick={() => view.pull(pullId)}
              disabled={pulling !== null}
              data-testid="ollama-pull-btn"
            >
              {view.done.has(pullId) ? (
                <>
                  <Check size={14} /> Done
                </>
              ) : (
                "Pull"
              )}
            </button>
          )
        )}
        {!offline && (
          <button
            className={cloudOnly && !mine ? "mb-pull-btn" : "hfl-link"}
            onClick={toggleVersions}
            aria-expanded={tags !== null}
            data-testid="ollama-versions-btn"
          >
            {tags !== null ? "Hide versions" : "Choose version"}
          </button>
        )}
        {installed.length > 0 && (
          <span className="mb-tag mb-installed-tag">
            <Check size={12} />{" "}
            {installed.length > 1 ? `${installed.length} installed` : "installed"}
          </span>
        )}
      </div>
    </article>
  );
}

function VersionRow({
  tag,
  view,
}: {
  tag: OllamaTag;
  view: OllamaLibraryViewProps;
}) {
  const installed = view.installedOllama.some(
    (m) => withTag(m.id) === withTag(tag.name),
  );
  const details = [
    tag.size || "runs on Ollama's servers (needs an Ollama sign-in)",
    tag.context && `${tag.context} context`,
    tag.input,
    tag.updated,
  ].filter(Boolean);
  return (
    <div className="hfl-gguf-file" data-testid={`ollama-version-${tag.name}`}>
      <div className="hfl-gguf-file-info">
        <div className="hfl-gguf-file-name">{tag.name}</div>
        <div className="hfl-gguf-file-meta">{details.join(" · ")}</div>
      </div>
      <div className="hfl-gguf-file-actions">
        {installed ? (
          <RemoveButton id={tag.name} view={view} />
        ) : (
          <button
            type="button"
            className="hfl-btn"
            onClick={() =>
              view.pulling === tag.name
                ? view.onStop(tag.name)
                : view.pull(tag.name)
            }
            disabled={view.pulling !== null && view.pulling !== tag.name}
          >
            {view.pulling === tag.name ? "Stop" : tag.size ? "Pull" : "Get"}
          </button>
        )}
      </div>
    </div>
  );
}

function RemoveButton({
  id,
  view,
}: {
  id: string;
  view: OllamaLibraryViewProps;
}) {
  return (
    <button
      className="mb-delete-btn"
      onClick={() => view.requestRemove(id)}
      disabled={view.deleting !== null}
    >
      {view.deleting === id ? (
        <span className="mb-spinner" />
      ) : view.confirmDelete === id ? (
        "Click again to confirm"
      ) : (
        <>
          <Trash2 size={14} /> Remove
        </>
      )}
    </button>
  );
}

/** The built-in catalog in the shape of a search result. */
function synthesizeFromFallback(
  fb: OllamaLibraryViewProps["fallback"],
): OllamaLibraryEntry[] {
  return fb.map((c) => {
    // Map the curated tags onto the live capability vocabulary so filtering
    // still works. Unknown tags get dropped (they'd never match a filter).
    const knownCaps = new Set(Object.keys(CAP_COLORS));
    const renamed: Record<string, string> = {
      embed: "embedding",
      reasoning: "thinking",
    };
    const caps = [...new Set(c.tags.map((t) => renamed[t] ?? t))].filter((t) =>
      knownCaps.has(t),
    );
    return {
      name: c.id,
      description: c.desc,
      capabilities: caps,
      sizes: c.size ? [c.size] : [],
      pulls: 0,
      tag_count: 0,
      updated_relative: "",
    };
  });
}
