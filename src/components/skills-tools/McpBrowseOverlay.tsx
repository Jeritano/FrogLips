import { useRef } from "react";
import { Blocks, X } from "lucide-react";
import { isBackdropClick } from "../../lib/backdrop";
import { useModalA11y } from "../../lib/use-modal-a11y";
import { McpView } from "../McpView";

/** The MCP server window: installed servers, the registries, adding by hand. */
export function McpBrowseOverlay({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  return (
    <div
      className="cs-body-overlay"
      data-testid="st-mcp-browse-overlay"
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Browse and add MCP servers"
      ref={ref}
    >
      <div className="cs-body-box cs-body-box--wide">
        <header className="cs-body-header">
          <h3 className="cs-body-title">
            <Blocks size={15} aria-hidden="true" /> MCP servers
          </h3>
          <button
            type="button"
            className="cs-panel-close"
            onClick={onClose}
            aria-label="Close server browser"
          >
            <X size={16} />
          </button>
        </header>
        <div className="cs-body-fill">
          <McpView />
        </div>
      </div>
    </div>
  );
}
