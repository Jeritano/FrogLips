/* Calls that reach further than their tool normally may, each allowed only by
 * a person's own answer to that one call: a new .env settings file, a web app
 * running on this Mac, and programs that may use Ollama's API or disks, the
 * clipboard and app settings. No remembered, run-wide, policy or unattended
 * approval covers them; without the person's answer the native side refuses
 * them. */

/** The address of a web app on this Mac, or null. Only the loopback names;
 *  ports are checked natively (`local_app_port` in src-tauri/src/agent/web.rs). */
export function localAppUrl(raw: unknown): URL | null {
  try {
    const u = new URL(String(raw ?? ""));
    const web = u.protocol === "http:" || u.protocol === "https:";
    return web && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

/** `.env`, or `.env.` and a plain ending. The native side decides which names
 *  it creates (`is_env_file` in src-tauri/src/agent/fs.rs). */
export function isEnvFileName(path: unknown): boolean {
  const name = String(path ?? "").split("/").pop() ?? "";
  return /^\.env(\.[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(name);
}

const LOADS_PAGES: ReadonlySet<string> = new Set(["web_fetch", "browser_navigate"]);
const RUNS_PROGRAMS: ReadonlySet<string> = new Set(["run_shell", "run_code", "task_create"]);

/** What a call needs a person's own answer for. */
export type PersonOnlyReason = "env-file" | "local-app" | "ollama" | "mac";

export function personOnlyReasons(
  name: string,
  args: Record<string, unknown>,
): PersonOnlyReason[] {
  if (LOADS_PAGES.has(name)) return localAppUrl(args.url) ? ["local-app"] : [];
  if (RUNS_PROGRAMS.has(name)) {
    const reasons: PersonOnlyReason[] = [];
    if (args.use_ollama === true) reasons.push("ollama");
    if (args.use_mac === true) reasons.push("mac");
    return reasons;
  }
  if (name === "write_file") return isEnvFileName(args.path) ? ["env-file"] : [];
  if (name === "write_files" && Array.isArray(args.files)) {
    const env = args.files.some((f) =>
      isEnvFileName((f as { path?: unknown } | null)?.path),
    );
    return env ? ["env-file"] : [];
  }
  return [];
}

/** The first of them, or null when the usual approvals cover the call. */
export function personOnlyReason(
  name: string,
  args: Record<string, unknown>,
): PersonOnlyReason | null {
  return personOnlyReasons(name, args)[0] ?? null;
}
