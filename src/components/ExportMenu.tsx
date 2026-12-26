import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import {
  conversationToMarkdown,
  safeFilename,
  type ExportMode,
} from "../lib/export";
import { saveErrorText, saveTextFile } from "../lib/save-text-file";
import type { Conversation, Message } from "../types";

interface Props {
  conversation: Conversation;
  messages: Message[];
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  disabled: boolean;
}

const MODES: ReadonlyArray<{ mode: ExportMode; label: string }> = [
  { mode: "plain", label: "Plain Markdown" },
  { mode: "detailed", label: "Detailed Markdown" },
];

/** How long the "Saved to …" note stays under the button. */
const SAVED_NOTE_MS = 6000;

/** Export-as-Markdown dropdown: a button plus a menu of the two formats. */
export function ExportMenu({
  conversation,
  messages,
  open,
  onToggle,
  onClose,
  disabled,
}: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(null), SAVED_NOTE_MS);
    return () => clearTimeout(t);
  }, [saved]);

  const save = async (mode: ExportMode) => {
    const suffix = mode === "detailed" ? "detailed" : undefined;
    const name = safeFilename(conversation.title, "md", suffix);
    const text = conversationToMarkdown(conversation, messages, mode);
    setSaved(null);
    setFailed(null);
    onClose();
    try {
      setSaved(await saveTextFile(name, text));
    } catch (e) {
      setFailed(saveErrorText(e));
    }
  };

  return (
    <div className="export-menu-wrap" ref={wrap}>
      <button
        data-testid="export-btn"
        className="agent-toggle"
        disabled={disabled}
        onClick={onToggle}
        title="Export conversation as Markdown"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Download size={16} /> Export ▾
      </button>
      {open && (
        <div role="menu" className="export-menu" data-testid="export-menu">
          {MODES.map(({ mode, label }) => (
            <button
              key={mode}
              role="menuitem"
              data-testid={`export-${mode}`}
              className="export-menu-item"
              onClick={() => void save(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {saved && !open && (
        <div role="status" className="export-saved" data-testid="export-saved">
          Saved to {saved}
        </div>
      )}
      {failed && !open && (
        <div role="alert" className="export-saved" data-testid="export-failed">
          {failed}
        </div>
      )}
    </div>
  );
}
