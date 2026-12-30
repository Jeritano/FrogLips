/**
 * One Hugging Face model in the results. The buttons follow its format: an
 * MLX model is downloaded whole, a GGUF model opens its list of files (drawn
 * by the parent as `children`), and for any other format the card leads to
 * versions this Mac can run.
 */
import { memo, type ReactNode } from "react";
import { abbrev, paramPill, relTime } from "../../lib/format";
import { Zap, Download, Heart, Check } from "lucide-react";
import { PIPELINE_COLOR } from "./constants";
import { extractParams, type HfModel } from "./loader";

interface Props {
  model: HfModel;
  installed: boolean;
  pulling: boolean;
  done: boolean;
  /** Another model is downloading; one runs at a time. */
  blocked?: boolean;
  err?: string;
  onPull: (id: string) => void;
  onStop: (id: string) => void;
  onOpenHf: (id: string) => void;
  onRemove: (id: string) => void;
  /** Make a copy of the model without its refusals. */
  onAbliterate: (id: string) => void;
  /** Search for smaller versions made from this model. */
  onFindVersions: (id: string) => void;
  confirmDelete: string | null;
  /** The list of GGUF files is open. */
  expanded: boolean;
  onToggleFiles: (id: string) => void;
  /** Label of the files button once they are known, e.g. "8 files · 2-9 GB". */
  filesSummary?: string | null;
  children?: ReactNode;
}

// Memoized: the grid draws hundreds of these, and the parent's handlers are
// stable.
export const ModelCard = memo(function ModelCard(props: Props) {
  const { model: m } = props;
  const tags = (m.tags ?? []).map((t) => t.toLowerCase());
  const isMlx = tags.includes("mlx") || m.id.startsWith("mlx-community/");
  const isGguf = tags.includes("gguf");
  const providers = m.providers ?? [];
  const params = paramPill(extractParams(m));
  const updated = relTime(m.lastModified);
  const license = tags.find((t) => t.startsWith("license:"))?.slice(8);
  const pipeline = m.pipeline_tag ?? null;
  const pColor = pipeline ? (PIPELINE_COLOR[pipeline] ?? "#6b7280") : null;

  return (
    <div
      className={`hfl-card ${props.expanded ? "hfl-card-expanded" : ""}`}
      data-testid="hf-model-card"
    >
      <div className="hfl-card-head">
        <div className="hfl-avatar" aria-hidden>
          {m.id.charAt(0).toUpperCase()}
        </div>
        <div className="hfl-card-id" title={m.id}>
          {m.id}
        </div>
        {providers.length > 0 && (
          <span className="hfl-bolt" title={`Runs at ${providers.join(", ")}`}>
            <Zap size={16} />
          </span>
        )}
      </div>
      <div className="hfl-card-chips">
        {pipeline && (
          <span
            className="hfl-pipeline"
            style={{ background: `${pColor}22`, color: pColor ?? undefined }}
          >
            {pipeline.replace(/-/g, " ")}
          </span>
        )}
        {params && <span className="hfl-param-pill">{params}</span>}
        {isGguf && <span className="hfl-lib-pill">GGUF</span>}
        {isMlx && <span className="hfl-lib-pill">MLX</span>}
        {!isGguf && !isMlx && m.library_name && (
          <span className="hfl-lib-pill">{m.library_name}</span>
        )}
        {m.contextLength && (
          <span className="hfl-lib-pill" title="Context window in tokens">
            {abbrev(m.contextLength)} context
          </span>
        )}
        {license && <span className="hfl-lib-pill">{license}</span>}
        {m.gated && (
          <span
            className="hfl-lib-pill"
            title="Accept the publisher's terms on Hugging Face before downloading"
          >
            must accept terms
          </span>
        )}
      </div>
      <div className="hfl-card-foot">
        <span className="hfl-updated">
          {updated ? `Updated ${updated}` : "—"}
        </span>
        <span className="hfl-stats">
          <span title="Downloads">
            <Download size={12} /> {abbrev(m.downloads)}
          </span>
          <span title="Likes" style={{ marginLeft: 8 }}>
            <Heart size={12} /> {abbrev(m.likes)}
          </span>
        </span>
      </div>
      {props.err && <div className="hfl-card-err">{props.err}</div>}
      <div className="hfl-card-actions" data-testid={`hfl-action-${m.id}`}>
        <button
          type="button"
          className="hfl-link"
          onClick={() => props.onOpenHf(m.id)}
        >
          Open page ↗
        </button>
        {!isMlx && !isGguf && (
          <button
            type="button"
            className="hfl-btn"
            title="Find smaller versions of this model that run on this Mac"
            onClick={() => props.onFindVersions(m.id)}
          >
            Find versions
          </button>
        )}
        {!isGguf && pipeline === "text-generation" && (
          <button
            type="button"
            className="hfl-btn"
            title="Make a copy that no longer turns requests down"
            onClick={() => props.onAbliterate(m.id)}
          >
            Remove refusals
          </button>
        )}
        {isGguf && (
          <button
            type="button"
            className="hfl-btn"
            onClick={() => props.onToggleFiles(m.id)}
            aria-expanded={props.expanded}
          >
            {props.filesSummary ?? (props.expanded ? "Hide files" : "View files")}{" "}
            {props.expanded ? "▴" : "▾"}
          </button>
        )}
        {isMlx &&
          (props.installed ? (
            <button
              type="button"
              className="hfl-btn hfl-btn-delete"
              onClick={() => props.onRemove(m.id)}
            >
              {props.confirmDelete === m.id
                ? "Click again to confirm"
                : "Remove"}
            </button>
          ) : props.pulling ? (
            <button
              type="button"
              className="hfl-btn"
              onClick={() => props.onStop(m.id)}
            >
              <span className="mb-spinner" /> Stop
            </button>
          ) : (
            <button
              type="button"
              className="hfl-btn"
              onClick={() => props.onPull(m.id)}
              disabled={props.done || props.blocked}
            >
              {props.done ? (
                <>
                  <Check size={14} /> Done
                </>
              ) : (
                "Download"
              )}
            </button>
          ))}
      </div>
      {props.expanded && props.children && (
        <div
          className="hfl-card-gguf-files"
          data-testid={`hfl-gguf-files-${m.id}`}
        >
          {props.children}
        </div>
      )}
    </div>
  );
});
