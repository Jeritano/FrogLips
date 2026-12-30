import { Download, Heart } from "lucide-react";
import { abbrev, paramPill, relTime } from "../../lib/format";
import { PIPELINE_COLOR } from "../hf-library/constants";
import { extractParams, type HfModel } from "../hf-library/loader";
import { Button, Spinner } from "../ui";

/** One catalog card — matches the HF library's `.hfl-card` layout (avatar,
 *  id, pipeline + param + library chips, updated/downloads/likes), with an
 *  llmpm Install/Serve action. */
export function LlmpmCard({
  m,
  installed,
  serving,
  busy,
  anyBusy,
  onInstall,
  onServe,
}: {
  m: HfModel;
  installed: boolean;
  serving: boolean;
  /** This card's own op is in flight (show spinner). */
  busy: boolean;
  /** ANY install/serve is in flight (disable this card's action too). */
  anyBusy: boolean;
  onInstall: () => void;
  onServe: () => void;
}) {
  const initial = (m.id.split("/")[0]?.[0] ?? m.id[0] ?? "?").toUpperCase();
  const pipeline = m.pipeline_tag ?? null;
  const pColor = pipeline ? (PIPELINE_COLOR[pipeline] ?? "#6b7280") : null;
  const params = paramPill(extractParams(m));
  const updated = relTime(m.lastModified);
  return (
    <div className="hfl-card">
      <div className="hfl-card-head">
        <div className="hfl-avatar" aria-hidden>
          {initial}
        </div>
        <div className="hfl-card-id" title={m.id}>
          {m.id}
        </div>
      </div>
      <div className="hfl-card-chips">
        {pipeline && (
          <span
            className="hfl-pipeline"
            style={{
              borderColor: pColor ?? undefined,
              color: pColor ?? undefined,
            }}
          >
            {pipeline.replace(/-/g, " ")}
          </span>
        )}
        {params && <span className="hfl-param-pill">{params}</span>}
        {m.library_name && (
          <span className="hfl-lib-pill">{m.library_name}</span>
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
      <div className="hfl-card-actions">
        {serving ? (
          <Button size="sm" variant="secondary" disabled>
            Serving
          </Button>
        ) : installed ? (
          <Button
            size="sm"
            variant="primary"
            onClick={onServe}
            disabled={anyBusy}
            aria-busy={busy}
          >
            {busy ? <Spinner label="Serving" /> : "Serve"}
          </Button>
        ) : (
          <Button
            size="sm"
            onClick={onInstall}
            disabled={anyBusy}
            aria-busy={busy}
          >
            {busy ? <Spinner label="Installing" /> : "Install"}
          </Button>
        )}
      </div>
    </div>
  );
}
