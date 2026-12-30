import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { Message } from "../../types";
import { useGrammarVersion } from "../Markdown";
import type { FindBarProps } from "./FindBar";
import {
  applyFindMarks,
  clearFindMarks,
  FIND_CURRENT_CLASS,
} from "./find-marks";

/**
 * Find in the open chat (Cmd+F), in place of the webview's own: that one does
 * not see the messages behind "Show earlier messages".
 */
export function useFind({
  listRef,
  visible,
  messages,
  stopFollowing,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  visible: boolean;
  messages: Message[];
  /** Keeps the list at a match instead of going back to the newest text. */
  stopFollowing: () => void;
}): { open: boolean; bar: FindBarProps } {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  /** The marks from top to bottom. */
  const marksRef = useRef<HTMLElement[]>([]);
  // The query the view was last scrolled for: new messages are marked without
  // scrolling back to the current match.
  const scrolledQueryRef = useRef("");
  // The colors of a code block can arrive late and replace its text, with the
  // marks in it.
  const grammarVersion = useGrammarVersion();

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  // On the document, because the list itself does not take the focus.
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        if (!listRef.current) return;
        e.preventDefault();
        setOpen(true);
        // Once it is drawn. What was searched before is selected, so typing
        // replaces it.
        requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else if (e.key === "Escape" && open) {
        close();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close, visible]);

  /** Goes to a match; past the last one comes the first. */
  const focusMatch = useCallback((i: number) => {
    const marks = marksRef.current;
    if (marks.length === 0) return;
    const clamped = ((i % marks.length) + marks.length) % marks.length;
    marks.forEach((m, j) =>
      m.classList.toggle(FIND_CURRENT_CLASS, j === clamped),
    );
    const target = marks[clamped];
    // A redraw since the last search may have taken the mark away.
    if (target?.isConnected) {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    setCurrent(clamped);
  }, []);
  const onNext = useCallback(
    () => focusMatch(current + 1),
    [focusMatch, current],
  );
  const onPrev = useCallback(
    () => focusMatch(current - 1),
    [focusMatch, current],
  );

  // Marks the matches. Runs after the list was drawn, with every row in it
  // while Find is open.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    clearFindMarks(el);
    if (!open || !query) {
      scrolledQueryRef.current = "";
      marksRef.current = [];
      setTotal(0);
      return;
    }
    const marks = applyFindMarks(el, query);
    marksRef.current = marks;
    setTotal(marks.length);
    if (marks.length > 0) {
      const start = Math.min(current, marks.length - 1);
      const clamped = start < 0 ? 0 : start;
      marks.forEach((m, j) =>
        m.classList.toggle(FIND_CURRENT_CLASS, j === clamped),
      );
      if (scrolledQueryRef.current !== query) {
        scrolledQueryRef.current = query;
        stopFollowing();
        marks[clamped]?.scrollIntoView({ block: "center", behavior: "auto" });
      }
      setCurrent(clamped);
    } else {
      setCurrent(0);
    }
    return () => clearFindMarks(el);
    // Not on `current`: going to a match moves the highlight itself. Nor on
    // the reply being written: marking the whole chat again for every token
    // would be far too slow, and its matches are found once it is saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, messages, grammarVersion]);

  return {
    open,
    bar: {
      query,
      onQueryChange: (q) => {
        setQuery(q);
        setCurrent(0);
      },
      current,
      total,
      onNext,
      onPrev,
      onClose: close,
      inputRef,
    },
  };
}
