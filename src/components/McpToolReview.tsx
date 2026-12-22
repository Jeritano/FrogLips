import type { McpToolReview } from "../types";
import { VisibleText } from "./VisibleText";

/**
 * A running MCP server's tool list in full — each tool's description and
 * argument schema exactly as the agent receives them. A list that changed
 * since it was accepted stays off until it is accepted here.
 */
export function McpToolReviewPanel({
  name,
  review,
  busy,
  onAccept,
  onClose,
}: {
  name: string;
  review: McpToolReview;
  busy: boolean;
  onAccept: () => void;
  onClose: () => void;
}) {
  const changed = review.state === "changed";
  const pending = review.state !== "accepted";
  return (
    <div
      className="st-tool-review"
      role="region"
      aria-label={`Tools of MCP server ${name}`}
      data-testid={`st-mcp-review-${name}`}
    >
      <div className="st-tool-review-note">
        {changed
          ? `${name} now describes its tools differently from the list you accepted. Its tools are off until you accept this list. Read each description: it is the server's own text and goes to the agent as is.`
          : review.state === "new"
            ? `First connection to ${name}. These are its tools as the agent will see them. If the list changes later, its tools are turned off until you review it again.`
            : `The tools of ${name} as the agent sees them.`}
      </div>
      {review.tools.length === 0 ? (
        <div className="st-empty">This server offers no tools.</div>
      ) : (
        <ul className="st-tool-review-list">
          {review.tools.map((t) => (
            <li key={t.name} className="st-tool-review-item">
              <div className="st-row-name">
                <VisibleText text={t.name} />
              </div>
              <div className="st-tool-review-desc">
                {t.description ? <VisibleText text={t.description} /> : "(no description)"}
              </div>
              <pre className="st-tool-review-schema">
                <VisibleText text={JSON.stringify(t.inputSchema ?? {}, null, 2)} />
              </pre>
            </li>
          ))}
        </ul>
      )}
      <div className="st-tool-review-actions">
        {pending && (
          <button
            type="button"
            className="st-browse-btn"
            onClick={onAccept}
            disabled={busy}
            data-testid={`st-mcp-accept-${name}`}
          >
            {changed ? "Accept and turn on" : "Looks right"}
          </button>
        )}
        <button
          type="button"
          className="st-section-toggle-all"
          onClick={onClose}
        >
          {changed ? "Keep off" : "Close"}
        </button>
      </div>
    </div>
  );
}
