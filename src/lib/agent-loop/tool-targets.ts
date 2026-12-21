/* Every path a tool call writes, removes or copies from, shared by deny
 * rules, the sensitive-location check and the confirmation summary. */

import securityManifest from "../../../src-tauri/security-manifest.json";
import {
  foldPath,
  holdsProtectedPath,
  isCredentialName,
  isHomeConfigLocation,
  isLookalikeHiddenName,
  matchesProtectedPath,
} from "../protected-paths";
import { headerOfLine, patchLines } from "./patch-headers";

export interface ToolTargets {
  /** Paths the call creates, changes or removes, exactly as given. */
  writes: string[];
  /** Paths the call only reads from (the source of a copy). */
  reads: string[];
  /** False when the arguments do not say which files are affected. */
  complete: boolean;
}

const NONE: ToolTargets = { writes: [], reads: [], complete: true };

/** Tools that change files. Their effect must be expressible as paths. */
const FILE_TOOLS = new Set([
  "write_file",
  "write_files",
  "edit_file",
  "multi_edit",
  "apply_patch",
  "format_code",
  "make_dir",
  "move_path",
  "copy_path",
  "delete_path",
]);

export function isFileTool(name: string): boolean {
  return FILE_TOOLS.has(name);
}

/** Every file a unified diff names, including rename and copy headers. */
export function patchPaths(patch: string): string[] {
  return readPatchPaths(patch).paths;
}

/** [`patchPaths`], and whether a header could not be read, in which case the
 *  list may be missing a file. */
function readPatchPaths(patch: string): {
  paths: string[];
  unreadable: boolean;
} {
  const out = new Set<string>();
  let unreadable = false;
  for (const line of patchLines(patch)) {
    const header = headerOfLine(line);
    if (header === "unreadable") {
      unreadable = true;
      continue;
    }
    if (header) {
      if (header.path && header.path !== "/dev/null") out.add(header.path);
      continue;
    }
    const moved = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (moved) out.add(moved[1].trim());
  }
  return { paths: [...out], unreadable };
}

export function toolTargets(
  name: string,
  args: Record<string, unknown>,
): ToolTargets {
  const str = (k: string): string =>
    typeof args[k] === "string" ? (args[k] as string) : "";
  const known = (writes: string[], reads: string[] = []): ToolTargets => ({
    writes: writes.filter(Boolean),
    reads: reads.filter(Boolean),
    complete: writes.length > 0 && writes.every(Boolean),
  });
  switch (name) {
    case "write_file":
    case "edit_file":
    case "multi_edit":
    case "format_code":
    case "make_dir":
    case "delete_path":
      return known([str("path")]);
    case "move_path":
      return known([str("from"), str("to")]);
    case "copy_path":
      return known([str("to")], [str("from")]);
    case "write_files":
      return known(
        (Array.isArray(args.files) ? args.files : []).map((f) =>
          f && typeof (f as { path?: unknown }).path === "string"
            ? (f as { path: string }).path
            : "",
        ),
      );
    case "apply_patch": {
      const { paths, unreadable } = readPatchPaths(str("patch"));
      const t = known(paths);
      return unreadable ? { ...t, complete: false } : t;
    }
    case "screenshot":
      // No out_path = a generated temp file; any other value must be a path.
      return args.out_path == null || args.out_path === ""
        ? NONE
        : known([str("out_path")]);
    default:
      return NONE;
  }
}

/* ── Sensitive locations ── */

/**
 * Collapse `.` and `..` without touching the disk, so a detour through another
 * folder is judged by where it ends up. Leading `..` of a relative path is kept.
 */
export function collapsePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "..") {
      const top = out.length > 0 ? out[out.length - 1] : undefined;
      if (top === undefined || top === "~" || top === "..") out.push(seg);
      else if (top !== "") out.pop();
      // top === "" is the filesystem root: `/..` is `/`.
    } else if (seg === "" ? out.length === 0 : seg !== ".") {
      out.push(seg);
    }
  }
  return out.join("/");
}

const HOME_TOKENS: readonly string[] =
  securityManifest.protectedPaths.homeRelative.map((e) => e.path.toLowerCase());
const ABSOLUTE_TOKENS: readonly string[] =
  securityManifest.protectedPaths.absolute.map((e) => e.path.toLowerCase());

/** Locations the manifest's protected paths do not list whose content shells
 *  or build tools run, that hold credentials, or that hold project policy. */
const EXTRA_TOKENS: readonly string[] = [
  ".bash_login",
  ".bash_logout",
  ".zlogin",
  ".zlogout",
  ".config/fish",
  ".config/git",
  ".git-credentials",
  ".cargo/config",
  ".cargo/config.toml",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".froglips",
];

/** True when `lower` contains `token` as whole, consecutive path segments. */
function hasSegments(lower: string, token: string): boolean {
  return `/${lower}/`.includes(`/${token}/`);
}

/**
 * True when `raw` is a system, credential, auto-run or tool-configuration
 * location. Writes there always ask, whatever blanket approval is active. The
 * native write gate stays authoritative for what is refused outright.
 * Names are compared the way macOS compares them (protected-paths.ts).
 * `workspaceRoot` is the run's explicitly chosen workspace, if any: a hidden
 * home folder chosen as the workspace is not a settings location for itself.
 */
export function isSensitivePath(
  raw: string,
  workspaceRoot?: string | null,
): boolean {
  const collapsed = collapsePath(raw);
  const lower = foldPath(collapsed);
  const base = lower.split("/").pop() ?? lower;
  const cb = securityManifest.credentialBasenames;
  return (
    // The same protected set and name rules the Rust gates enforce.
    matchesProtectedPath(lower) ||
    isCredentialName(lower) ||
    collapsed.split("/").some(isLookalikeHiddenName) ||
    isHomeConfigLocation(lower, workspaceRoot) ||
    ABSOLUTE_TOKENS.some((t) => lower === t || lower.startsWith(`${t}/`)) ||
    HOME_TOKENS.some((t) => hasSegments(lower, t)) ||
    EXTRA_TOKENS.some((t) => hasSegments(lower, t)) ||
    // Climbing out of the home folder: where it lands is not known here.
    lower.startsWith("~/..") ||
    cb.prefixes.some((p) => base.startsWith(p)) ||
    cb.exact.includes(base) ||
    ["/usr/", "/bin/", "/sbin/", "/private/var/"].some((p) =>
      lower.startsWith(p),
    ) ||
    lower.includes("/library/startupitems/") ||
    // Files macOS runs on a double-click, and anything inside such a bundle.
    /\.(command|terminal|workflow|tool|app)(\/|$)/.test(lower) ||
    // Git settings and hooks name programs that git later runs.
    /(^|\/)\.git(\/(.*\/)?(config(\.worktree)?|hooks(\/.*)?|info\/attributes))?$/.test(
      lower,
    ) ||
    base === ".gitattributes" ||
    base === ".gitmodules"
  );
}

/** True when moving `raw` away would carry a protected entry with it: home,
 *  or a folder above a protected entry. */
export function holdsProtectedEntry(raw: string): boolean {
  return holdsProtectedPath(foldPath(collapsePath(raw)));
}
