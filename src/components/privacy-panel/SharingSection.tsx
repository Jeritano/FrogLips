import type { CloudShareKind } from "../../lib/cloud-sharing";
import { SHARE_ROWS, type ShareState } from "./share-rows";

/** The switches for private context in messages to cloud models. */
export function SharingSection({
  share,
  onToggle,
}: {
  share: ShareState;
  onToggle: (kind: CloudShareKind, on: boolean) => void;
}) {
  return (
    <section className="privacy-section">
      <h3>Sharing with cloud models</h3>
      <p className="privacy-muted">
        Private context is added to messages sent to a cloud model, or to
        a model on another machine in your network, only if you switch it
        on here. Models known to run on this Mac always get it; an Ollama
        model Froglips cannot place counts as a cloud model. In agent mode
        the memory and knowledge-search tools follow the same switches.
      </p>
      {SHARE_ROWS.map((r) => (
        <label key={r.kind} className="privacy-share-row">
          <input
            type="checkbox"
            checked={share[r.kind]}
            onChange={(e) => onToggle(r.kind, e.target.checked)}
          />{" "}
          Send my {r.label.toLowerCase()} to cloud models
        </label>
      ))}
    </section>
  );
}
