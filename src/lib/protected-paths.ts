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
type Group = {
  dirs?: string[];
  paths: string[];
  except?: string[];
  anywhere?: boolean;
};
/** A folder pattern whose matching entries are protected, below home
 *  (`home`) or absolute. */
type StartupFolder = {
  home: boolean;
  path: string;
  names: string[];
  except: string[];
};

/**
 * The manifest's `runsLater` inventory as rows and patterns, lexically: a
 * group's `~` bases and absolute bases, and for `$ZDOTDIR` home and the XDG
 * zsh folder. Its rows count in home only (a project's `.nvmrc` is no
 * startup file); its `anyDepth` names count in any folder. Folders that
 * variables or startup files move are known only to the Rust gates.
 */
function runsLater(): {
  homeOnly: string[];
  absolute: string[];
  folders: StartupFolder[];
} {
  const out = {
    homeOnly: [] as string[],
    absolute: [] as string[],
    folders: [] as StartupFolder[],
  };
  for (const g of securityManifest.runsLater.groups as Group[]) {
    const bases: { home: boolean; path: string }[] = [];
    for (const d of g.dirs ?? []) {
      if (d === "$ZDOTDIR") {
        bases.push({ home: true, path: "" }, { home: true, path: ".config/zsh" });
      } else if (d === "~") bases.push({ home: true, path: "" });
      else if (d.startsWith("~/")) bases.push({ home: true, path: d.slice(2) });
      else if (d.startsWith("/")) bases.push({ home: false, path: d.slice(1) });
    }
    for (const b of bases) {
      for (const rel of g.paths) {
        const full = [b.path, rel].filter(Boolean).join("/");
        if (!full.includes("*")) {
          if (!b.home) out.absolute.push(`/${full}`);
          else out.homeOnly.push(full);
          continue;
        }
        const parts = full.split("/");
        const name = parts.pop() ?? "";
        out.folders.push({
          home: b.home,
          path: parts.join("/"),
          names: [name],
          except: g.except ?? [],
        });
      }
    }
  }
  return out;
}
const RUNS_LATER = runsLater();

const homeRows: readonly Row[] = securityManifest.protectedPaths.homeRelative;
const absoluteRows: readonly Row[] = securityManifest.protectedPaths.absolute;

/** Protected rows that count wherever their names appear, folded: the
 *  manifest's protected paths and the inventory's `anyDepth` names. */
export const HOME_TOKENS: readonly string[] = [
  ...homeRows.map((r) => r.path),
  ...securityManifest.runsLater.anyDepth,
].map(foldPath);
/** The inventory's rows below home, folded: they count directly in home only,
 *  not wherever the name appears. */
const HOME_ONLY_TOKENS: readonly string[] = RUNS_LATER.homeOnly.map(foldPath);
/** Folded name endings protected wherever an entry so named is (`.zwc`). */
const NAME_SUFFIXES: readonly string[] =
  securityManifest.runsLater.nameSuffixes.map(foldName);
/** Every absolute protected row, folded. */
export const ABSOLUTE_TOKENS: readonly string[] = [
  ...absoluteRows.map((r) => r.path),
  ...RUNS_LATER.absolute,
].map(foldPath);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HOME_TOKEN_RES: readonly RegExp[] = HOME_TOKENS.map(
  (t) => new RegExp(`(^|/)${escapeRe(t)}(/|$)`),
);

/** `~` or `/Users/<name>`, as typed by the model, or the leading `..` steps
 *  of a relative path, which may climb from the workspace into home. */
const HOME_ROOT = String.raw`(?:~|/users/[^/]+|\.\.(?:/\.\.)*)`;
const HOME_ONLY_RES: readonly RegExp[] = HOME_ONLY_TOKENS.map(
  (t) => new RegExp(`^${HOME_ROOT}/${escapeRe(t)}(/|$)`),
);

/** Folders that hold a protected entry, relative to home or absolute. */
function ancestorsOf(token: string): string[] {
  const parts = token.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}
const HOME_ANCESTOR_RE = new RegExp(
  `^${HOME_ROOT}(?:/(?:${[
    ...new Set([...HOME_TOKENS, ...HOME_ONLY_TOKENS].flatMap(ancestorsOf)),
  ]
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

/** Names protected in every folder: the single names of the inventory's
 *  `anywhere` groups (zsh reads its startup files from whatever folder
 *  ZDOTDIR names), as whole-name regexes. */
const NAMES_ANYWHERE: readonly RegExp[] = (
  securityManifest.runsLater.groups as Group[]
)
  .filter((g) => g.anywhere)
  .flatMap((g) => g.paths.filter((p) => p && !p.includes("/")))
  .map((n) => new RegExp(`^${globRe(foldName(n))}$`));

const STARTUP_FOLDERS: readonly StartupFolder[] = RUNS_LATER.folders;

/** A startup-code folder's names below its root as regex bodies. */
const folderParts = (path: string): string[] => {
  const folded = foldPath(path);
  return folded ? folded.split("/").map(globRe) : [];
};
const rootOf = (f: StartupFolder) => (f.home ? HOME_ROOT : "");
const namesRe = (names: string[]) =>
  `/(?:${names.map((n) => globRe(foldName(n))).join("|")})(?:/|$)`;

/** Entries in startup-code folders (`*.pth` in the Python user site), each
 *  with the entries it leaves out. */
const STARTUP_ENTRY_RES: readonly { re: RegExp; except: RegExp | null }[] =
  STARTUP_FOLDERS.map((f) => {
    const folder = `^${rootOf(f)}${folderParts(f.path)
      .map((p) => `/${p}`)
      .join("")}`;
    return {
      re: new RegExp(`${folder}${namesRe(f.names)}`),
      except: f.except.length ? new RegExp(`${folder}${namesRe(f.except)}`) : null,
    };
  });

/** A startup-code folder or a folder between its root and it. */
const STARTUP_LEVEL_RES: readonly RegExp[] = STARTUP_FOLDERS.flatMap((f) => {
  const parts = folderParts(f.path);
  return parts.map(
    (_, i) => new RegExp(`^${rootOf(f)}/${parts.slice(0, i + 1).join("/")}$`),
  );
});

/** True when a folded path is, or is inside, a manifest protected entry. */
export function matchesProtectedPath(folded: string): boolean {
  for (const tok of ABSOLUTE_TOKENS) {
    if (folded === tok || folded.startsWith(`${tok}/`)) return true;
  }
  return (
    folded
      .split("/")
      .some(
        (name) =>
          NAME_SUFFIXES.some((s) => name.endsWith(s)) ||
          NAMES_ANYWHERE.some((re) => re.test(name)),
      ) ||
    HOME_TOKEN_RES.some((re) => re.test(folded)) ||
    HOME_ONLY_RES.some((re) => re.test(folded)) ||
    STARTUP_ENTRY_RES.some(
      ({ re, except }) => re.test(folded) && !except?.test(folded),
    )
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
