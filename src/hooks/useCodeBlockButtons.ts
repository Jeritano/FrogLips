import { useCallback, useRef, type MouseEvent } from "react";
import { toggleWrap } from "../lib/code-wrap";
import { copyShownText, shownText } from "../lib/copy-text";
import { saveErrorText, saveTextFile } from "../lib/save-text-file";

/** The code of the block a button belongs to. */
const codeOf = (button: HTMLElement) =>
  button.closest(".code-block")?.querySelector("pre code");

async function save(button: HTMLElement, folder: string | null | undefined) {
  const code = codeOf(button);
  if (!code) return;
  // Named after the block's language by lib/markdown.ts.
  const name = button.getAttribute("data-filename") || "snippet.txt";
  const flash = (label: string, title: string) => {
    const before = button.title;
    button.textContent = label;
    button.title = title;
    setTimeout(() => {
      button.textContent = "Save";
      button.title = before;
    }, 4000);
  };
  try {
    const dest = await saveTextFile(
      name,
      shownText(code.textContent ?? ""),
      folder,
    );
    if (dest) flash("Saved", `Saved to ${dest}`);
  } catch (err) {
    flash("Not saved", saveErrorText(err));
  }
}

async function copy(button: HTMLElement) {
  const code = codeOf(button);
  if (!code) return;
  const ok = await copyShownText(code.textContent ?? "");
  if (!ok) return;
  button.classList.add("copied");
  button.textContent = "Copied";
  setTimeout(() => {
    button.classList.remove("copied");
    button.textContent = "Copy";
  }, 1200);
}

/**
 * Click handler for the Wrap, Save and Copy buttons of all code blocks inside
 * an element; every place that shows markdown needs it. The buttons are part of
 * the HTML that lib/markdown.ts makes, so they have no handlers of their own and
 * show their state through their text and classes.
 */
export function useCodeBlockButtons(
  /** Where Save starts. */
  workspaceRoot: string | null | undefined,
  /** Called after a block was wrapped or unwrapped. Must be stable. */
  onWrap?: () => void,
) {
  const workspaceRootRef = useRef(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;
  return useCallback((e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const pressed = (selector: string) => {
      const found = target.closest?.(selector);
      return found instanceof HTMLElement ? found : null;
    };
    const toWrap = pressed(".code-wrap-btn")?.closest(".code-block");
    if (toWrap) {
      toggleWrap(toWrap);
      onWrap?.();
      return;
    }
    const download = pressed(".code-download-btn");
    if (download) return void save(download, workspaceRootRef.current);
    const copyBtn = pressed(".code-copy-btn");
    if (copyBtn) void copy(copyBtn);
  }, [onWrap]);
}
