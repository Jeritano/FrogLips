import {
  useCallback,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { api } from "../lib/tauri-api";

export interface CitationConfirm {
  /** The file that will really open, after links are followed. */
  resolved: string;
  /** The path the citation named, when it is a link to `resolved`. */
  linkedFrom?: string;
  line?: number;
}

export interface CitationOpener {
  /** Event-delegated chat-window click handler for `.citation-chip` anchors. */
  onCitationClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
  /** Pending confirmation (the real file to open) or null. */
  citationConfirm: CitationConfirm | null;
  /** Dismiss the confirmation modal. */
  dismissConfirm: () => void;
  /** Confirm + open; later citations of the same file open without asking. */
  confirmOpen: () => void;
}

/**
 * File-citation opener. Citation chips carry model-authored, therefore
 * untrusted, `data-path` text — this hook confines the path to the workspace
 * root, refuses traversal/absolute escapes, asks the backend which file the
 * path really is (links followed), and has the user confirm that file before it
 * first opens. Opening is by that real path, so a link changed after the
 * confirmation is refused rather than followed.
 *
 * `onError` surfaces refusals to the host; `onOpened` reports the editor that
 * handled a successful open.
 */
export function useCitationOpener(
  workspaceRoot: string | null,
  onError: (msg: string) => void,
  onOpened: (label: string) => void,
): CitationOpener {
  const [citationConfirm, setCitationConfirm] =
    useState<CitationConfirm | null>(null);
  // Real files the user already agreed to open in this session.
  const trustedRef = useRef<Set<string>>(new Set());

  // Perform the actual editor-open IPC call. Only reached with a path that has
  // already passed confinement checks and (first time) user confirm.
  const doOpenCitation = useCallback(
    (resolved: string, line?: number) => {
      api
        .agentOpenPathInEditor(resolved, line)
        .then((prog) => {
          const label =
            prog === "code"
              ? "VS Code"
              : prog === "cursor"
                ? "Cursor"
                : "text editor";
          onOpened(label);
        })
        .catch((err2) => onError(`Open failed: ${err2}`));
    },
    [onError, onOpened],
  );

  const onCitationClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const chip = target.closest(".citation-chip") as HTMLAnchorElement | null;
      if (!chip) return;
      e.preventDefault();
      e.stopPropagation();
      const path = (chip.getAttribute("data-path") ?? "").trim();
      const lineRaw = chip.getAttribute("data-line");
      const line = lineRaw ? Number(lineRaw) : undefined;
      if (!path) return;

      // Reject anything that isn't a clearly-relative, non-traversing path.
      // Absolute (`/…`), home-relative (`~/…`), Windows-drive (`C:\…`) and any
      // `..` segment are refused outright.
      const isAbsolute =
        path.startsWith("/") ||
        path.startsWith("~") ||
        /^[A-Za-z]:[\\/]/.test(path);
      const hasTraversal = path.split(/[\\/]/).some((seg) => seg === "..");
      if (isAbsolute || hasTraversal) {
        onError("Refused to open citation: path escapes the workspace.");
        return;
      }

      // A relative path is only safe if we have a workspace root to anchor it.
      if (!workspaceRoot) {
        onError("Set a workspace root before opening file citations.");
        return;
      }
      const sep =
        workspaceRoot.includes("\\") && !workspaceRoot.includes("/")
          ? "\\"
          : "/";
      const root = workspaceRoot.replace(/[\\/]+$/, "");
      const joined = `${root}${sep}${path.replace(/^[\\/]+/, "")}`;
      // Guard the join: the resolved path must remain under the root prefix.
      if (joined !== root && !joined.startsWith(root + sep)) {
        onError("Refused to open citation: path escapes the workspace.");
        return;
      }

      api
        .agentResolveOpenTarget(joined)
        .then((real) => {
          if (trustedRef.current.has(real.path)) {
            doOpenCitation(real.path, line);
            return;
          }
          setCitationConfirm({
            resolved: real.path,
            linkedFrom: real.redirected ? joined : undefined,
            line,
          });
        })
        .catch((err2) => onError(`Refused to open citation: ${err2}`));
    },
    [workspaceRoot, doOpenCitation, onError],
  );

  const dismissConfirm = useCallback(() => setCitationConfirm(null), []);

  const confirmOpen = useCallback(() => {
    if (!citationConfirm) return;
    trustedRef.current.add(citationConfirm.resolved);
    doOpenCitation(citationConfirm.resolved, citationConfirm.line);
    setCitationConfirm(null);
  }, [citationConfirm, doOpenCitation]);

  return { onCitationClick, citationConfirm, dismissConfirm, confirmOpen };
}
