import { useRef } from "react";
import { X } from "lucide-react";
import { MemoryPanel } from "../components/MemoryPanel";
import { useModalA11y } from "../lib/use-modal-a11y";

export function MemoriesWindow({
  refreshToken,
  workspaceRoot,
  conversationId,
  onClose,
}: {
  /** Changes when memories were added elsewhere. */
  refreshToken: number;
  workspaceRoot: string | null;
  conversationId: number | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  return (
    <div
      className="memories-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Memories"
      tabIndex={-1}
    >
      <div className="memories-modal" ref={ref}>
        <div className="memories-modal-header">
          <span>Memories</span>
          <button onClick={onClose} aria-label="Close" className="memories-close">
            <X size={16} />
          </button>
        </div>
        <MemoryPanel
          startOpen
          refreshToken={refreshToken}
          workspaceRoot={workspaceRoot}
          conversationId={conversationId}
        />
      </div>
    </div>
  );
}
