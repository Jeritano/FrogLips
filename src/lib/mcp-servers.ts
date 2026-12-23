import type {
  AppSettings,
  McpServerConfig,
  McpToolDescriptor,
} from "../types";
import { api } from "./tauri-api";
import { logDiag } from "./diagnostics";

/* ── MCP server config: settings.json is the source of truth ───────────────
 *
 * `settings.json` (the Rust `Settings`) is authoritative. Saved env values
 * are kept in the Keychain: settings_get returns each one as "__keychain__",
 * and that marker is sent back unchanged on save and on start, where Rust
 * fills in the value for the same command, arguments and other variables
 * only.
 * `localStorage` only
 * holds a pre-paint index — name, transport and enabled, never a command,
 * args, env values or URL — so the Installed list isn't empty for the one
 * frame before `settings_get` resolves. Entries read from that index are
 * placeholders: they can be shown but never saved or started.
 *
 * Older versions cached the full config (env secrets included) under the
 * legacy key. It is read once as a migration source when settings.json has no
 * servers, imported with every server disabled (so nothing starts without the
 * user turning it on), and deleted as soon as settings.json holds the list.
 */

const INDEX_KEY = "mcp.servers.index";
const LEGACY_KEY = "mcp.servers";

type Transport = "stdio" | "remote";
interface IndexEntry {
  name: string;
  transport: Transport;
  enabled: boolean;
}

/** True for an entry built from the pre-paint index (not a real config). */
export function isPlaceholder(cfg: McpServerConfig): boolean {
  return cfg.placeholder === true;
}

/** Message for an action attempted before settings.json has loaded. */
const NOT_LOADED = "MCP server settings are still loading — try again.";

function readIndex(): IndexEntry[] {
  try {
    const raw = localStorage.getItem(INDEX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is IndexEntry =>
        !!e &&
        typeof e === "object" &&
        typeof (e as IndexEntry).name === "string" &&
        ((e as IndexEntry).transport === "stdio" ||
          (e as IndexEntry).transport === "remote"),
    );
  } catch {
    return [];
  }
}

/** Full configs cached by older versions, if still present. */
function readLegacy(): McpServerConfig[] {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is McpServerConfig =>
        !!s &&
        typeof s === "object" &&
        typeof (s as McpServerConfig).name === "string" &&
        typeof (s as McpServerConfig).command === "string",
    );
  } catch {
    return [];
  }
}

function removeLegacy(): void {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* best-effort */
  }
}

/** Mirror the authoritative list into the pre-paint index. Best-effort. */
function writeIndex(list: McpServerConfig[]): void {
  const index: IndexEntry[] = list.map((c) => ({
    name: c.name,
    transport: c.url ? "remote" : "stdio",
    enabled: c.enabled !== false,
  }));
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    /* quota / private-mode — the index is best-effort, settings.json is truth */
  }
}

/**
 * Synchronous pre-paint read: placeholders built from the index (or, before
 * the first migration, from the legacy cache's names only). Malformed data →
 * `[]` (never throws).
 */
export function readCachedConfigs(): McpServerConfig[] {
  let index = readIndex();
  if (index.length === 0) {
    index = readLegacy().map((c) => ({
      name: c.name,
      transport: c.url ? "remote" : "stdio",
      enabled: c.enabled !== false,
    }));
  }
  return index.map((e) => ({
    name: e.name,
    command: "",
    enabled: e.enabled,
    transport: e.transport,
    placeholder: true,
  }));
}

/**
 * Reconcile the authoritative settings.json value and return the canonical
 * server list.
 *
 * - settings.json has servers → it wins; refresh the index, drop the legacy
 *   cache.
 * - settings.json empty/absent but the legacy cache has servers → adopt them
 *   as a one-time migration, all disabled. `migrated` tells the caller to
 *   persist them; the legacy cache is deleted once that save succeeds.
 * - both empty → `[]`.
 */
export function reconcileConfigs(settings: AppSettings | null): {
  configs: McpServerConfig[];
  migrated: boolean;
} {
  const fromSettings = settings?.mcp_servers ?? null;
  if (fromSettings && fromSettings.length > 0) {
    writeIndex(fromSettings);
    removeLegacy();
    return { configs: fromSettings, migrated: false };
  }
  const legacy = readLegacy();
  if (legacy.length > 0) {
    return {
      configs: legacy.map((c) => ({ ...c, enabled: false })),
      migrated: true,
    };
  }
  writeIndex([]);
  return { configs: [], migrated: false };
}

/**
 * Run once at app start so the legacy plaintext cache never outlives the
 * upgrade: dropped at once when settings.json holds the list, otherwise
 * migrated (every server disabled) and dropped once that save succeeds.
 */
export async function migrateLegacyMcpCache(
  settings: AppSettings | null,
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>,
): Promise<void> {
  if (!settings) return;
  const { configs, migrated } = reconcileConfigs(settings);
  if (migrated) await persistConfigs(configs, updateSettings);
}

/** Config fields that belong in settings.json (no UI-only markers). */
function forSettings(c: McpServerConfig): McpServerConfig {
  const { placeholder: _p, transport: _t, ...rest } = c;
  return rest;
}

/**
 * Persist the authoritative MCP server list to settings.json, then mirror the
 * index. Throws (and changes nothing locally) when the save fails or when the
 * list still holds pre-paint placeholders, so callers can show the error and
 * keep the UI truthful.
 */
export async function persistConfigs(
  list: McpServerConfig[],
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>,
): Promise<void> {
  if (list.some(isPlaceholder)) throw new Error(NOT_LOADED);
  try {
    await updateSettings({ mcp_servers: list.map(forSettings) });
  } catch (err) {
    logDiag({
      level: "warn",
      source: "mcp",
      message: "persistConfigs: settings_set failed",
      detail: err,
    });
    throw err instanceof Error ? err : new Error(String(err));
  }
  writeIndex(list);
  removeLegacy();
}

/**
 * Start (or restart) a configured server with its saved settings. Env values
 * stay as the Keychain marker; the first start of a launch asks in a native
 * dialog, which is what lets the app start it again at the next launch.
 */
export async function startMcpConfig(
  cfg: McpServerConfig,
): Promise<McpToolDescriptor[]> {
  if (isPlaceholder(cfg)) throw new Error(NOT_LOADED);
  if (cfg.url) return api.mcpStartRemoteServer(cfg.name, cfg.url);
  return api.mcpStartServer(
    cfg.name,
    cfg.command,
    cfg.args,
    cfg.env,
    cfg.env_files,
  );
}

/** The variable names typed for "give as files": split at commas and
 *  spaces, each once, in the order typed. */
export function parseFileVariables(text: string): string[] {
  const names = text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [...new Set(names)];
}

/** The one of `keys` that a name typed for "give as files" means: the
 *  variable spelled exactly so, else the only one that differs from it in
 *  letter case alone. npm reads its `npm_config_` variables in any letter
 *  case, so two spellings of one of those are one setting and neither is
 *  picked. Null when no variable, or more than one, could be meant (the
 *  start is then refused). Same rule as the native side (`variable_named` in
 *  `src-tauri/src/mcp/mod.rs`). */
export function fileVariableKey(keys: string[], name: string): string | null {
  const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const want = lower(name);
  const twins = [...new Set(keys.filter((k) => lower(k) === want))];
  if (twins.length === 1) return twins[0];
  const npm = want.startsWith("npm_config_");
  return twins.length > 1 && !npm && twins.includes(name) ? name : null;
}

/** The variables a local server still gets in its environment, sorted.
 *  Every saved value is a Keychain value; while the server runs, other
 *  programs of the user can read all of them. */
export function variablesInEnvironment(cfg: McpServerConfig): string[] {
  if (cfg.url) return [];
  const keys = Object.keys(cfg.env ?? {});
  const files = new Set(
    (cfg.env_files ?? []).map((name) => fileVariableKey(keys, name.trim())),
  );
  return keys.filter((k) => !files.has(k)).sort();
}

/** The line shown with a local server whose variables are in its
 *  environment. */
export function environmentNote(names: string[]): string {
  return `While it runs, any program you run, approved agent commands included, can read ${names.join(", ")} from its environment. A server that reads a NAME_FILE variable can get a value as a file instead.`;
}

/**
 * Remove a server: save the list without it first (nothing changes if that
 * fails), then stop it and delete its stored credentials. Returns the new list.
 */
export async function removeMcpConfig(
  list: McpServerConfig[],
  name: string,
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>,
): Promise<McpServerConfig[]> {
  const next = list.filter((c) => c.name !== name);
  await persistConfigs(next, updateSettings);
  await api.mcpRemoveServer(name);
  return next;
}

/**
 * Turn a server on or off. Saves first; turning it off also stops it, so its
 * tools disappear now rather than at the next launch. Returns the new list.
 */
export async function setMcpEnabled(
  list: McpServerConfig[],
  name: string,
  enabled: boolean,
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>,
): Promise<McpServerConfig[]> {
  const next = list.map((c) => (c.name === name ? { ...c, enabled } : c));
  await persistConfigs(next, updateSettings);
  if (!enabled) {
    await api.mcpStopServer(name).catch(() => undefined); // not running
  }
  return next;
}

/**
 * Save a server that was just started. If the save fails the server is
 * stopped, and a new server's credentials are removed, so nothing runs (or
 * stays stored) without a row the user can see and remove.
 */
export async function saveStartedConfig(
  list: McpServerConfig[],
  cfg: McpServerConfig,
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>,
): Promise<McpServerConfig[]> {
  const next = [...list.filter((c) => c.name !== cfg.name), cfg];
  try {
    await persistConfigs(next, updateSettings);
  } catch (err) {
    const existing = list.some((c) => c.name === cfg.name && !isPlaceholder(c));
    await (existing
      ? api.mcpStopServer(cfg.name)
      : api.mcpRemoveServer(cfg.name)
    ).catch(() => undefined);
    throw err;
  }
  return next;
}

/**
 * A valid server name (`[A-Za-z0-9_-]`, 1–64) that the agent can address:
 * underscores only singly and between other characters, so
 * `mcp__<server>__<tool>` always splits at the right `__`. Other characters
 * become `-`.
 */
export function normalizeServerName(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/_+/g, "_")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return (cleaned || "server").slice(0, 64).replace(/[-_]+$/g, "") || "server";
}

/** Remote (URL) server, including a placeholder from the pre-paint index. */
export function isRemoteConfig(cfg: McpServerConfig): boolean {
  return !!cfg.url || cfg.transport === "remote";
}

/** One-line, human-readable text of an error thrown by these helpers. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Split an argument line on spaces; quotes keep a part with spaces together. */
export function splitArgs(line: string): string[] {
  const parts = line.match(/(?:"[^"]*"|'[^']*'|[^\s"']+|["'])+/g) ?? [];
  return parts.map((p) => p.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

/** Inverse of splitArgs for one argument. */
export function quoteArg(a: string): string {
  if (a && !/[\s"']/.test(a)) return a;
  return a.includes("'") ? `"${a}"` : `'${a}'`;
}
