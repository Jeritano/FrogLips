/**
 * Lexical checks against the protected-path manifest for the renderer's risk
 * badge. The Rust path gates are authoritative; these decide only whether a
 * call must be confirmed on its own instead of riding a blanket approval.
 *
 * Names are compared the way macOS compares file names: canonical
 * decomposition, full case folding and the HFS+-ignored characters removed,
 * matching `fold_name` in src-tauri/src/security_manifest.rs.
 */
import securityManifest from "../../src-tauri/security-manifest.json";

const IGNORABLE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/gu;

/** Fold one file name. Errs toward calling names equal (deny side only). */
export function foldName(name: string): string {
  if (/^[\x00-\x7F]*$/.test(name)) return name.toLowerCase();
  let out = "";
  for (const raw of name.normalize("NFD").replace(IGNORABLE, "")) {
    // Capital sharp s lowercases to `ß`, whose fold is `ss`.
    const ch = raw === "\u1E9E" ? "\u00DF" : raw;
    // Per character, so no context rule (final sigma) changes the result.
    for (const up of ch.toUpperCase()) out += up.toLowerCase();
  }
  return out.normalize("NFD");
}

/** Folders the macOS data volume also shows under `/System/Volumes/Data`. */
const DATA_VOLUME_RE =
  /^\/system\/volumes\/data(?=\/(?:users|library|applications|private|opt|usr\/local|volumes)(?:\/|$))/;

/** Fold every component of a slash-separated path, and spell the data
 *  volume's firmlinked folders (`/System/Volumes/Data/Users/...`) the short
 *  way, as the Rust gates do. */
export function foldPath(path: string): string {
  return path.split("/").map(foldName).join("/").replace(DATA_VOLUME_RE, "");
}

/** A hidden name spelled with non-ASCII characters that fold to plain ASCII. */
export function isLookalikeHiddenName(name: string): boolean {
  if (/^[\x00-\x7F]*$/.test(name)) return false;
  const folded = foldName(name);
  return folded.startsWith(".") && /^[\x00-\x7F]*$/.test(folded);
}

type Row = { path: string };
const homeRows: readonly Row[] = securityManifest.protectedPaths.homeRelative;
const absoluteRows: readonly Row[] = securityManifest.protectedPaths.absolute;

const HOME_TOKENS: readonly string[] = homeRows.map((r) => foldPath(r.path));
const ABSOLUTE_TOKENS: readonly string[] = absoluteRows.map((r) =>
  foldPath(r.path),
);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HOME_TOKEN_RES: readonly RegExp[] = HOME_TOKENS.map(
  (t) => new RegExp(`(^|/)${escapeRe(t)}(/|$)`),
);

/** `~` or `/Users/<name>`, as typed by the model. */
const HOME_ROOT = String.raw`(?:~|/users/[^/]+)`;

/** Folders that hold a protected entry, relative to home or absolute. */
function ancestorsOf(token: string): string[] {
  const parts = token.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}
const HOME_ANCESTOR_RE = new RegExp(
  `^${HOME_ROOT}(?:/(?:${[...new Set(HOME_TOKENS.flatMap(ancestorsOf))]
    .map(escapeRe)
    .join("|")}))?/?$`,
);
const ABSOLUTE_ANCESTORS: ReadonlySet<string> = new Set(
  ABSOLUTE_TOKENS.flatMap((t) => ancestorsOf(t).map((a) => `/${a}`)).filter(
    (a) => a !== "/",
  ),
);

/** One folded name glob as a regex body: `*` matches within one name. */
const globRe = (g: string) => g.split("*").map(escapeRe).join("[^/]*");

type StartupFolder = { path: string; names: string[] };
const STARTUP_FOLDERS: readonly StartupFolder[] =
  securityManifest.startupCodeFolders.folders;

/** A startup-code folder's names below home as regex bodies; none for home. */
const folderParts = (path: string): string[] => {
  const folded = foldPath(path);
  return folded ? folded.split("/").map(globRe) : [];
};

/** Entries in startup-code folders (`*.pth` in the Python user site). */
const STARTUP_ENTRY_RES: readonly RegExp[] = STARTUP_FOLDERS.map(
  (f) =>
    new RegExp(
      `^${HOME_ROOT}${folderParts(f.path)
        .map((p) => `/${p}`)
        .join("")}/(?:${f.names.map((n) => globRe(foldName(n))).join("|")})(?:/|$)`,
    ),
);

/** A startup-code folder or a folder between home and it. */
const STARTUP_LEVEL_RES: readonly RegExp[] = STARTUP_FOLDERS.flatMap((f) => {
  const parts = folderParts(f.path);
  return parts.map(
    (_, i) => new RegExp(`^${HOME_ROOT}/${parts.slice(0, i + 1).join("/")}$`),
  );
});

/** True when a folded path is, or is inside, a manifest protected entry. */
export function matchesProtectedPath(folded: string): boolean {
  for (const tok of ABSOLUTE_TOKENS) {
    if (folded === tok || folded.startsWith(`${tok}/`)) return true;
  }
  return (
    HOME_TOKEN_RES.some((re) => re.test(folded)) ||
    STARTUP_ENTRY_RES.some((re) => re.test(folded))
  );
}

/** True when a folded path is home, or a folder above a protected entry, so
 *  moving or removing it would carry protected files to an unprotected path. */
export function holdsProtectedPath(folded: string): boolean {
  const p = folded.replace(/\/+$/, "") || "/";
  return (
    HOME_ANCESTOR_RE.test(p) ||
    ABSOLUTE_ANCESTORS.has(p) ||
    STARTUP_LEVEL_RES.some((re) => re.test(p))
  );
}

/** True when the file name of a folded path matches a credential name rule. */
export function isCredentialName(folded: string): boolean {
  const base = folded.split("/").pop() ?? folded;
  const cb = securityManifest.credentialBasenames;
  return (
    cb.prefixes.some((p) => base.startsWith(p)) ||
    cb.suffixes.some((s) => base.endsWith(s)) ||
    cb.exact.includes(base)
  );
}

const HOME_CONFIG_RE = new RegExp(`^${HOME_ROOT}/(?:\\.[^/]+|library)(?:/|$)`);
/** iCloud Drive and File Provider folders hold documents, not settings. */
const HOME_DOCUMENT_STORES_RE = new RegExp(
  `^${HOME_ROOT}/library/(?:mobile documents|cloudstorage)(?:/|$)`,
);

/** True for a hidden entry directly in home (and anything inside it) or for
 *  ~/Library: where shells, tools and macOS look for startup code and
 *  settings. A write there is confirmed on its own unless it lands inside an
 *  explicitly chosen workspace that is itself one of those folders. */
export function isHomeConfigLocation(
  folded: string,
  workspaceRoot?: string | null,
): boolean {
  if (!HOME_CONFIG_RE.test(folded) || HOME_DOCUMENT_STORES_RE.test(folded)) {
    return false;
  }
  if (!workspaceRoot) return true;
  const ws = foldPath(workspaceRoot).replace(/\/+$/, "");
  // Home, or a folder above it, is not a project workspace.
  if (ws === "" || ws === "/users" || new RegExp(`^${HOME_ROOT}$`).test(ws)) {
    return true;
  }
  return !(folded === ws || folded.startsWith(`${ws}/`));
}
