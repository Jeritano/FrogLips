/* Shell commands an advance approval may cover: one plain command from the
 * table below, judged by its form ("git status"), never by its first word. */

import { isSensitivePath } from "./tool-targets";

export interface RoutineCommand {
  /** What a remembered approval is stored under, e.g. "git status". */
  key: string;
  program: string;
  /** Builds and tests: they execute code from the project itself. */
  runsProjectCode: boolean;
}

/** Word separators, as `sh` splits: spaces and tabs only. */
const BLANK = /^[ \t]$/;
/** Any other space or line break; a command holding one is not plain. The
 *  native side (`plain_words` in agent/git.rs) refuses the same set. */
const OTHER_SPACE = /^[\s\u0085]$/;

/**
 * Split into words, honouring simple quotes. Returns null for anything that is
 * not a single plain command: operators, redirects, substitutions, variables,
 * escapes, globs, braces, unbalanced quotes, or whitespace `sh` does not split
 * on.
 */
export function splitPlainCommand(command: string): string[] | null {
  const words: string[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (const ch of command) {
    if (ch === "\n" || ch === "\r" || ch === "\0") return null;
    if (OTHER_SPACE.test(ch) && !BLANK.test(ch)) return null;
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && /[$`\\!]/.test(ch)) return null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (BLANK.test(ch)) {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else if (/[;&|<>`$\\(){}*?[\]#!]/.test(ch)) {
      return null;
    } else if (ch === "~" && !started) {
      // `sh` expands a leading `~` to a home folder.
      return null;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(cur);
  return words.length > 0 ? words : null;
}

/**
 * True when `word` is, or may be read as, one of the options in `denied`.
 * Programs accept unique abbreviations of long options, so a prefix counts.
 */
function isDeniedOption(word: string, rule: Rule): boolean {
  if (!word.startsWith("-") || !rule.deny) return false;
  const name = word.split("=")[0];
  return rule.deny.some((d) => {
    if (d.startsWith("--")) {
      return name.length >= 3 && name.startsWith("--") && d.startsWith(name);
    }
    // find- and go-style: `-name` is one option, and go also takes `--name`.
    if (rule.singleDashNames) {
      if (name.replace(/^--/, "-") === d) return true;
      const letters = rule.bundledLetters;
      return (
        !!letters &&
        d.length === 2 &&
        /^-[^-]/.test(name) &&
        [...name.slice(1)].every((c) => letters.includes(c)) &&
        name.includes(d[1])
      );
    }
    // Single letters can be bundled (-xvf) or carry a value (-ofile).
    return !name.startsWith("--") && name.includes(d[1]);
  });
}

/** Is this path inside the project, and not a credential or settings file? */
function pathStaysInProject(value: string, workspaceRoot: string | null): boolean {
  if (value.split("/").includes("..") || isSensitivePath(value, workspaceRoot))
    return false;
  if (value.startsWith("~")) return false;
  if (!value.startsWith("/")) return true;
  const root = workspaceRoot?.replace(/\/+$/, "");
  return !!root && (value === root || value.startsWith(`${root}/`));
}

/** Is this argument safe to pass: inside the project, and not a credential or
 *  settings file? Every text after a colon is read as a file name too
 *  (`HEAD:.env`, `-L1,9:.env`, `-L:name:.env`). */
function staysInProject(word: string, workspaceRoot: string | null): boolean {
  let value = word;
  if (word.startsWith("-")) {
    const eq = word.indexOf("=");
    const colon = word.indexOf(":");
    if (eq >= 0) {
      value = word.slice(eq + 1);
    } else {
      // `-f/path` hides a path in the option itself.
      const head = colon < 0 ? word : word.slice(0, colon);
      if (head.includes("/")) return false;
      if (colon < 0) return true;
      value = word.slice(colon + 1);
    }
  }
  if (!pathStaysInProject(value, workspaceRoot)) return false;
  for (let i = value.indexOf(":"); i >= 0; i = value.indexOf(":", i + 1)) {
    if (!pathStaysInProject(value.slice(i + 1), workspaceRoot)) return false;
  }
  return true;
}

/** Is a working folder given with a command inside the project? */
export function cwdStaysInProject(
  cwd: string,
  workspaceRoot: string | null,
): boolean {
  return !cwd.startsWith("-") && staysInProject(cwd, workspaceRoot);
}

interface Rule {
  /** Options that write files, run programs, or point at another project. */
  deny?: readonly string[];
  /** When set, every argument must be one of these. */
  only?: readonly string[];
  /** The program spells long options with one dash (find, go, swift). */
  singleDashNames?: boolean;
  /** Letters such a program also takes bundled into one word (`find -sL`),
   *  so a denied one-letter option counts inside such a word. */
  bundledLetters?: string;
  runsProjectCode?: boolean;
}

/** Git options that enter submodules, whose own config may start programs.
 *  The native side refuses these in every reading git command. */
const GIT_SUBMODULES = [
  "--ignore-submodules",
  "--no-ignore-submodules",
  "--submodule",
  "--recurse-submodules",
];
const GIT_OUTPUT = [
  "--output",
  "--ext-diff",
  "--textconv",
  "--no-index",
  ...GIT_SUBMODULES,
];

/** Options that add every object a set of refs, the reflog or the index
 *  names. `git show` prints a file object among them whole. */
const GIT_ALL_OBJECTS = [
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--glob",
  "--bisect",
  "--alternate-refs",
  "--indexed-objects",
  "--reflog",
  "--stdin",
  "--default",
];
/** Log options that show changes outside the paths given: whole commits, or
 *  a file under its earlier names. */
const GIT_PAST_PATHSPECS = ["--full-diff", "--follow"];
/** Options that redo merges to show them, which starts merge programs. */
const GIT_MERGE_REDO = ["--remerge-diff", "--diff-merges"];
/** Asks for a help page, which git hands to a viewer program that settings
 *  choose. No git command with it is routine. */
const GIT_HELP: Rule = { deny: ["--help"] };

/** Commands that only read, keyed by program or "program subcommand". */
const READ_ONLY: Readonly<Record<string, Rule>> = {
  pwd: { only: [] },
  whoami: { only: [] },
  // Options that follow links: a link's name says nothing about where it
  // leads.
  ls: { deny: ["-L", "--dereference"] },
  cat: {},
  head: {},
  tail: { deny: ["-f", "-F", "-r", "--follow", "--retry"] },
  wc: { deny: ["--files0-from"] },
  stat: {},
  diff: {},
  // Options that follow links while walking folders: a link's name says
  // nothing about the file it leads to.
  grep: { deny: ["-R", "-S", "-O", "--dereference-recursive"] },
  rg: {
    deny: ["--pre", "--pre-glob", "--hostname-bin", "--search-zip", "-z", "-L", "--follow"],
  },
  find: {
    singleDashNames: true,
    bundledLetters: "EHLPXdsx",
    deny: [
      "-L",
      "-H",
      "-follow",
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-delete",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls",
      "-files0-from",
      "-f",
    ],
  },
  // -v and -vv add the staged and unstaged changes in full.
  "git status": { deny: [...GIT_SUBMODULES, "-v", "--verbose"] },
  "git log": { deny: [...GIT_OUTPUT, ...GIT_PAST_PATHSPECS, ...GIT_MERGE_REDO] },
  "git diff": { deny: [...GIT_OUTPUT, ...GIT_ALL_OBJECTS] },
  "git show": { deny: [...GIT_OUTPUT, ...GIT_ALL_OBJECTS, ...GIT_MERGE_REDO, "--full-diff"] },
  "git blame": { deny: ["--contents", ...GIT_SUBMODULES] },
  "git ls-files": { deny: GIT_SUBMODULES },
  "git rev-parse": { deny: GIT_SUBMODULES },
  // --dirty and --broken check each submodule with the submodule's own config.
  "git describe": { deny: ["--dirty", "--broken", ...GIT_SUBMODULES] },
  "git branch": {
    only: ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--list", "--show-current"],
  },
  "git tag": { only: ["-l", "--list"] },
  "git remote": { only: ["-v", "--verbose"] },
  "git stash list": { only: [] },
  "git worktree list": { only: [] },
};

/** The programs of the read-only table that take no subcommand. The native
 *  side runs each with its reading rules (`shell-git-fixture.json`). */
export function routineReadingPrograms(): string[] {
  return Object.keys(READ_ONLY).filter((k) => !k.includes(" "));
}

const CARGO: Rule = {
  deny: ["--config", "--manifest-path", "--target-dir", "--artifact-dir", "-Z", "-C"],
  runsProjectCode: true,
};
const GO: Rule = {
  deny: [
    "-exec",
    "-toolexec",
    "-vettool",
    "-overlay",
    "-modfile",
    "-ldflags",
    "-gcflags",
    "-asmflags",
    "-o",
    "-C",
  ],
  singleDashNames: true,
  runsProjectCode: true,
};
const SWIFT: Rule = {
  deny: [
    "-Xswiftc",
    "-Xcc",
    "-Xcxx",
    "-Xlinker",
    "--toolchain",
    "--sdk",
    "--package-path",
    "--scratch-path",
    "--build-path",
  ],
  singleDashNames: true,
  runsProjectCode: true,
};

/** Builds, tests and linters: they run code that lives in the project. */
const PROJECT: Readonly<Record<string, Rule>> = {
  "cargo build": CARGO,
  "cargo check": CARGO,
  "cargo test": CARGO,
  "cargo clippy": CARGO,
  "cargo fmt": CARGO,
  "cargo doc": CARGO,
  "go build": GO,
  "go test": GO,
  "go vet": GO,
  "go fmt": GO,
  "swift build": SWIFT,
  "swift test": SWIFT,
  pytest: {
    deny: ["--basetemp", "--rootdir", "--override-ini", "-c", "-o", "-p"],
    runsProjectCode: true,
  },
  tsc: { runsProjectCode: true },
};

const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn"]);

function lookup(words: string[]): { key: string; rule: Rule; rest: string[] } | null {
  const tables = [READ_ONLY, PROJECT];
  for (const n of [3, 2, 1]) {
    if (words.length < n) continue;
    const key = words.slice(0, n).join(" ");
    for (const t of tables) {
      if (Object.prototype.hasOwnProperty.call(t, key)) {
        return { key, rule: t[key], rest: words.slice(n) };
      }
    }
  }
  return null;
}

/**
 * True when `command` begins with exactly the words of `key`, unquoted and
 * separated by spaces or tabs. The native side recognises a reading git
 * command only in that spelling and protects only that one
 * (`src-tauri/shell-git-fixture.json`), so no other spelling is routine.
 */
function headSpelledPlainly(command: string, key: string): boolean {
  return key.split(" ").every((w, i) => rawWords(command)[i] === w);
}

/** `command` split on spaces and tabs, quotes left in place. */
function rawWords(command: string): string[] {
  return command.replace(/^[ \t]+/, "").split(/[ \t]+/);
}

/**
 * A git path argument git may read as a pattern rather than as a name: a glob
 * or escape (git matches pathspecs itself, quoted or not), or pathspec magic
 * and index paths (`:(icase)…`, `:!…`, `:.env`).
 */
function gitPattern(word: string): boolean {
  return /[*?[\]\\]/.test(word) || word.startsWith(":");
}

/** The words git may read as revisions or paths: every word that is not an
 *  option, and every word after `--`. Option values are checked as paths. */
function gitPathWords(rest: string[]): string[] {
  const end = rest.indexOf("--");
  return rest.filter((w, i) => (end >= 0 && i > end) || !w.startsWith("-"));
}

/**
 * The table entry `command` falls under, or null when it has to be confirmed
 * each time. `workspaceRoot` lets absolute paths inside the project through.
 */
export function routineCommand(
  command: string,
  workspaceRoot: string | null = null,
): RoutineCommand | null {
  const words = splitPlainCommand(command);
  if (!words) return null;
  const program = words[0];
  const inProject = (rest: string[]) =>
    rest.every((w) => staysInProject(w, workspaceRoot));

  // `npm test` / `npm run <script>`: the key includes the script name.
  if (SCRIPT_RUNNERS.has(program)) {
    const isRun = words[1] === "run";
    const script = isRun ? words[2] : words[1] === "test" ? "test" : undefined;
    if (!script || !/^[A-Za-z0-9][\w:.-]*$/.test(script)) return null;
    const rest = words.slice(isRun ? 3 : 2);
    // Options before `--` belong to the package manager, not to the script.
    if (rest.length > 0 && rest[0] !== "--") return null;
    if (!inProject(rest)) return null;
    return {
      key: isRun ? `${program} run ${script}` : `${program} test`,
      program,
      runsProjectCode: true,
    };
  }
  // `make <target>`: plain target names only.
  if (program === "make") {
    if (words.length !== 2 || !/^[A-Za-z0-9][\w.-]*$/.test(words[1])) return null;
    return { key: `make ${words[1]}`, program, runsProjectCode: true };
  }

  const hit = lookup(words);
  if (!hit) return null;
  const { key, rule, rest } = hit;
  if (program === "git") {
    if (!headSpelledPlainly(command, key)) return null;
    if (rest.some((w) => isDeniedOption(w, GIT_HELP))) return null;
    if (gitPathWords(rest).some(gitPattern)) return null;
    // A fixed argument list is checked as typed: the native side matches
    // `git remote -v` by its spelling, quotes included.
    if (rule.only) {
      const raw = rawWords(command).filter((w) => w !== "").slice(words.length - rest.length);
      if (raw.length !== rest.length || raw.some((w, i) => w !== rest[i])) return null;
    }
  }
  if (rule.only && !rest.every((w) => rule.only!.includes(w))) return null;
  if (rest.some((w) => isDeniedOption(w, rule))) return null;
  if (!inProject(rest)) return null;
  return { key, program, runsProjectCode: rule.runsProjectCode === true };
}

/**
 * Does a list of approved commands cover `command`? Entries are table keys
 * ("git status"); a bare program name ("cargo") covers that program's table
 * entries and nothing else.
 */
export function approvedByList(
  command: string,
  approved: readonly string[] | null | undefined,
  workspaceRoot: string | null = null,
): boolean {
  if (!approved || approved.length === 0) return false;
  const routine = routineCommand(command, workspaceRoot);
  if (!routine) return false;
  return approved.some((a) => {
    const entry = a.trim();
    return entry === routine.key || entry === routine.program;
  });
}
