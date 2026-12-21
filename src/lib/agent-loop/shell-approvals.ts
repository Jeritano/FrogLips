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
    if (/\s/.test(ch) && !BLANK.test(ch)) return null;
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
    if (rule.singleDashNames) return name.replace(/^--/, "-") === d;
    // Single letters can be bundled (-xvf) or carry a value (-ofile).
    return !name.startsWith("--") && name.includes(d[1]);
  });
}

/** Is this argument safe to pass: inside the project, and not a credential or
 *  settings file? */
function staysInProject(word: string, workspaceRoot: string | null): boolean {
  let value = word;
  if (word.startsWith("-")) {
    const eq = word.indexOf("=");
    // `-f/path` hides a path in the option itself.
    if (eq < 0) return !word.includes("/");
    value = word.slice(eq + 1);
  }
  if (value.split("/").includes("..") || isSensitivePath(value, workspaceRoot))
    return false;
  // `rev:path` (git show HEAD:.env) names a file too.
  const colon = value.indexOf(":");
  if (colon >= 0) {
    const named = value.slice(colon + 1);
    if (named.split("/").includes("..") || isSensitivePath(named, workspaceRoot))
      return false;
  }
  if (value.startsWith("~")) return false;
  if (!value.startsWith("/")) return true;
  const root = workspaceRoot?.replace(/\/+$/, "");
  return !!root && (value === root || value.startsWith(`${root}/`));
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
  runsProjectCode?: boolean;
}

/** Git options that enter submodules, whose own config may start programs. */
const GIT_SUBMODULES = ["--ignore-submodules", "--submodule", "--recurse-submodules"];
const GIT_OUTPUT = [
  "--output",
  "--ext-diff",
  "--textconv",
  "--no-index",
  ...GIT_SUBMODULES,
];

/** Commands that only read, keyed by program or "program subcommand". */
const READ_ONLY: Readonly<Record<string, Rule>> = {
  pwd: { only: [] },
  whoami: { only: [] },
  ls: {},
  cat: {},
  head: {},
  tail: { deny: ["-f", "-F", "-r", "--follow", "--retry"] },
  wc: { deny: ["--files0-from"] },
  stat: {},
  diff: {},
  grep: {},
  rg: {
    deny: ["--pre", "--pre-glob", "--hostname-bin", "--search-zip", "-z"],
  },
  find: {
    singleDashNames: true,
    deny: [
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
  "git status": { deny: GIT_SUBMODULES },
  "git log": { deny: GIT_OUTPUT },
  "git diff": { deny: GIT_OUTPUT },
  "git show": { deny: GIT_OUTPUT },
  "git blame": { deny: ["--contents"] },
  "git ls-files": {},
  "git rev-parse": {},
  // --dirty and --broken check each submodule with the submodule's own config.
  "git describe": { deny: ["--dirty", "--broken"] },
  "git branch": {
    only: ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--list", "--show-current"],
  },
  "git tag": { only: ["-l", "--list"] },
  "git remote": { only: ["-v", "--verbose"] },
  "git stash list": { only: [] },
  "git worktree list": { only: [] },
};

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
  const raw = command.replace(/^[ \t]+/, "").split(/[ \t]+/);
  return key.split(" ").every((w, i) => raw[i] === w);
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
  if (program === "git" && !headSpelledPlainly(command, key)) return null;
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
