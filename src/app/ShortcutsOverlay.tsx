import { useRef } from "react";
import { X } from "lucide-react";
import { Kbd } from "../components/ui";
import { useModalA11y } from "../lib/use-modal-a11y";

/**
 * Keyboard-shortcuts cheatsheet, opened by pressing "?" outside any text field
 * and from the command palette. Shows ⌘ or Ctrl, whichever the platform uses;
 * the shortcuts accept both.
 */
export function ShortcutsOverlay({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  const mod =
    typeof navigator !== "undefined" && /Mac|iP(hone|ad|od)/.test(navigator.platform)
      ? "⌘"
      : "Ctrl";
  const rows: { keys: string[]; label: string }[] = [
    { keys: [mod, "N"], label: "New chat" },
    { keys: [mod, "K"], label: "Command palette" },
    { keys: [mod, "L"], label: "Browse & download models" },
    { keys: [mod, ","], label: "Open Settings" },
    { keys: ["?"], label: "Show this cheatsheet" },
    { keys: ["Esc"], label: "Close dialogs & menus" },
  ];
  return (
    <div
      className="memories-overlay"
      data-testid="shortcuts-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
    >
      <div ref={ref} className="memories-modal shortcuts-modal">
        <div className="memories-modal-header">
          <span>Keyboard shortcuts</span>
          <button onClick={onClose} aria-label="Close" className="memories-close">
            <X size={16} />
          </button>
        </div>
        <ul className="shortcuts-list">
          {rows.map((r) => (
            <li key={r.label} className="shortcuts-row">
              <span className="shortcuts-label">{r.label}</span>
              <span className="shortcuts-keys">
                {r.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
