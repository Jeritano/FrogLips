import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  applyTemplate,
  filterByTrigger,
  loadAllTemplates,
  type PromptTemplate,
} from "../../lib/prompt-templates";
import { detectSlashContext, type SlashContext } from "./slash-context";

/**
 * The menu of saved prompts that opens on `/` in the message box. Taking one
 * puts its text where the `/word` was.
 */
export function usePromptMenu(
  taRef: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (text: string) => void,
) {
  const [templates, setTemplates] = useState<PromptTemplate[]>(() =>
    loadAllTemplates(),
  );
  const [slashCtx, setSlashCtx] = useState<SlashContext | null>(null);
  const [menuIndex, setMenuIndex] = useState(0);

  const matches = useMemo(
    () => (slashCtx ? filterByTrigger(templates, slashCtx.prefix) : []),
    [templates, slashCtx],
  );
  // The list gets shorter as more is typed.
  useEffect(() => {
    if (menuIndex >= matches.length) setMenuIndex(0);
  }, [matches.length, menuIndex]);

  function pick(tpl: PromptTemplate) {
    if (!slashCtx) return;
    const before = text.slice(0, slashCtx.start);
    const after = text.slice(slashCtx.start + 1 + slashCtx.prefix.length);
    const { text: filled, firstVarRange } = applyTemplate(tpl);
    const insertedStart = before.length;
    setText(before + filled + after);
    setSlashCtx(null);
    // Once it is drawn: back to the box, with the prompt's first placeholder
    // selected so that typing replaces it.
    setTimeout(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      if (firstVarRange) {
        const start = insertedStart + firstVarRange.start;
        const end = insertedStart + firstVarRange.end;
        ta.setSelectionRange(start, end);
      } else {
        const pos = insertedStart + filled.length;
        ta.setSelectionRange(pos, pos);
      }
    }, 0);
  }

  /** Whether the open menu took the key. */
  function takesKey(e: KeyboardEvent): boolean {
    if (!slashCtx || matches.length === 0) return false;
    if (e.key === "ArrowDown") {
      setMenuIndex((i) => (i + 1) % matches.length);
    } else if (e.key === "ArrowUp") {
      setMenuIndex((i) => (i - 1 + matches.length) % matches.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      pick(matches[menuIndex]);
    } else if (e.key === "Escape") {
      setSlashCtx(null);
    } else {
      return false;
    }
    e.preventDefault();
    return true;
  }

  function followCaret(ta: HTMLTextAreaElement) {
    setSlashCtx(detectSlashContext(ta.value, ta.selectionStart ?? 0));
  }

  return {
    /** The prompts on offer; empty while the menu is closed. */
    matches,
    menuIndex,
    setMenuIndex,
    pick,
    takesKey,
    /** The text changed by typing. */
    typed(value: string, caret: number | null) {
      const ctx = caret == null ? null : detectSlashContext(value, caret);
      setSlashCtx(ctx);
      if (ctx) setMenuIndex(0);
    },
    /** The caret may have moved without a change of the text. */
    followCaret,
    followKey(e: KeyboardEvent<HTMLTextAreaElement>) {
      if (slashCtx === null && !["/", "Backspace"].includes(e.key)) return;
      followCaret(e.currentTarget);
    },
    close: () => setSlashCtx(null),
    /** Reads the saved prompts again. */
    refreshTemplates: () => setTemplates(loadAllTemplates()),
  };
}
