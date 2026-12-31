/* Which command runs a project's own tests, found from the files it holds. The
 * command is one of a fixed set: nothing a file says becomes part of it. */

import { api } from "../tauri-api";
import { collapsePath } from "./tool-targets";

export interface TestCommand {
  command: string;
  /** The project's folder. */
  folder: string;
}

const PYTHON_TEST = /^test_.*\.py$/;
const NODE_TEST = /\.test\.[cm]?js$/;

/** The folder nothing is looked for above: the workspace, else the home folder
 *  the file tools then work in (`.` when `path` does not show which). */
function topFolder(path: string, root: string | null): string {
  return root ? collapsePath(root) : (/^\/Users\/[^/]+/.exec(path)?.[0] ?? ".");
}

/** `path` in full, from the workspace when it is relative. "" when it lies
 *  outside. */
export function inWorkspace(path: string, root: string | null): string {
  const top = topFolder(path, root);
  const home = /^\/Users\/[^/]+/.exec(top)?.[0] ?? ".";
  const full = collapsePath(path.replace(/^~(?=\/|$)/, home));
  if (full === "" || full === top) return top;
  if (full.startsWith("/")) return full.startsWith(`${top}/`) ? full : "";
  return /^(?:~|\.\.)(?:\/|$)/.test(full) ? "" : `${top}/${full}`;
}

/** The folders that may hold the project `file` belongs to, nearest first. */
function foldersAbove(file: string, root: string | null): string[] {
  const top = topFolder(file, root);
  let folder = inWorkspace(file, root);
  const out: string[] = [];
  while (folder.startsWith(`${top}/`)) {
    folder = folder.slice(0, folder.lastIndexOf("/"));
    out.push(folder);
  }
  return out;
}

/** The test command of the project `file` belongs to; null when it has none. */
export async function testCommandFor(
  file: string,
  root: string | null,
): Promise<TestCommand | null> {
  for (const folder of foldersAbove(file, root)) {
    // A folder that is gone or cannot be read has no project of its own.
    const command = await commandIn(folder).catch(() => null);
    if (command) return { command, folder };
  }
  return null;
}

async function commandIn(folder: string): Promise<string | null> {
  const { files, folders } = await namesIn(folder);
  if (files.includes("package.json") && (await hasTestScript(`${folder}/package.json`))) {
    if (files.includes("pnpm-lock.yaml")) return "pnpm test";
    return files.includes("yarn.lock") ? "yarn test" : "npm test";
  }
  if (files.includes("Cargo.toml")) return "cargo test";
  if (files.includes("go.mod")) return "go test ./...";
  if (files.includes("Package.swift")) return "swift test";
  if (files.some((f) => NODE_TEST.test(f))) return "node --test";
  for (const sub of ["", "tests", "test"]) {
    if (sub && !folders.includes(sub)) continue;
    const names = sub ? (await namesIn(`${folder}/${sub}`)).files : files;
    const test = names.find((f) => PYTHON_TEST.test(f));
    if (!test) continue;
    const text = await textOf([folder, sub, test].filter(Boolean).join("/"));
    if (!/\bunittest\b/.test(text) || /\bpytest\b/.test(text)) return "pytest -q";
    return `python3 -m unittest discover${sub ? ` -s ${sub}` : ""}`;
  }
  return null;
}

async function namesIn(folder: string): Promise<{ files: string[]; folders: string[] }> {
  const { entries } = await api.agentListDir(folder);
  const names = (isFolder: boolean) =>
    entries.filter((e) => (e.kind === "dir") === isFolder).map((e) => e.name);
  return { files: names(false), folders: names(true) };
}

const textOf = async (path: string) => (await api.agentReadFile(path)).content;

/** `npm init` writes a test script that only says there are no tests. */
async function hasTestScript(path: string): Promise<boolean> {
  try {
    const found = JSON.parse(await textOf(path)) as { scripts?: { test?: unknown } } | null;
    const script = found?.scripts?.test;
    return typeof script === "string" && script.trim() !== "" && !/no test specified/i.test(script);
  } catch {
    return false;
  }
}
