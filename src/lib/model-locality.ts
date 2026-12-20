/* ── Model locality: one answer to "does this model run off this Mac?" ──────
 *
 * Every privacy, billing and routing decision that depends on where a model
 * runs goes through this module so the naming rules cannot drift between call
 * sites. Covered forms:
 *   - Ollama cloud tags, both `<name>:cloud` and `<name>:<size>-cloud`, plus any
 *     Ollama model the daemon itself reports as remote (renamed copies);
 *   - the built-in OpenRouter backend (always remote);
 *   - user custom backends, decided by the host of their `base_url`
 *     (loopback / private / `.local` hosts are local).
 */

/** True for an Ollama tag that the daemon forwards to ollama.com. */
export function isOllamaCloudTag(model: string | null | undefined): boolean {
  if (typeof model !== "string" || model.length === 0) return false;
  const m = model.trim().toLowerCase();
  return m.includes(":cloud") || m.endsWith("-cloud");
}

/**
 * Whether a host (from a custom backend's `base_url`) is a LOCAL inference
 * server: loopback, RFC1918 / CGNAT private space, link-local, IPv6 ULA, or an
 * mDNS `.local` name. Returns null when the URL cannot be parsed, so each
 * caller picks its own conservative default.
 */
export function classifyInferenceHost(
  baseUrl: string | undefined | null,
): "local" | "remote" | null {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return null;
  }
  // Drop a trailing FQDN dot and the brackets this runtime keeps on IPv6.
  const h = host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[/, "")
    .replace(/\]$/, "");
  if (h === "") return null;
  if (h === "localhost" || h.endsWith(".localhost")) return "local";
  if (h.endsWith(".local")) return "local";
  if (h === "::1" || h === "::") return "local";
  if (h.startsWith("fe80:")) return "local";
  if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return "local";
  const v4 = h.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = v4.slice(1).map((n) => Number(n));
    if (o.some((n) => n > 255)) return "remote";
    const [a, b] = o;
    if (a === 127 || a === 10) return "local";
    if (a === 192 && b === 168) return "local";
    if (a === 172 && b >= 16 && b <= 31) return "local";
    if (a === 169 && b === 254) return "local";
    if (a === 100 && b >= 64 && b <= 127) return "local";
    return "remote";
  }
  return "remote";
}

/** id → base_url for the user's custom backends (populated from settings). */
const customBackendHosts = new Map<string, string>();
/** Display names for custom backends, for "sent to <provider>" copy. */
const customBackendNames = new Map<string, string>();

export function registerCustomBackendHosts(
  backends:
    | ReadonlyArray<{ id?: string; base_url?: string; name?: string }>
    | null
    | undefined,
): void {
  customBackendHosts.clear();
  customBackendNames.clear();
  for (const b of backends ?? []) {
    if (b && typeof b.id === "string" && typeof b.base_url === "string") {
      customBackendHosts.set(b.id, b.base_url);
      if (typeof b.name === "string" && b.name.trim()) {
        customBackendNames.set(b.id, b.name.trim());
      }
    }
  }
}

/** base_url registered for a custom backend id, if known. */
export function customBackendBaseUrl(id: string | null | undefined): string | null {
  return customBackendHosts.get(id ?? "") ?? null;
}

/** Ollama model ids the daemon reported as served remotely. */
const remoteOllamaModels = new Set<string>();

/** Record which installed Ollama models the daemon reports as remote. */
export function registerRemoteOllamaModels(
  models: ReadonlyArray<{ id: string; remote?: boolean }> | null | undefined,
): void {
  remoteOllamaModels.clear();
  for (const m of models ?? []) {
    if (m && m.remote === true && typeof m.id === "string") {
      remoteOllamaModels.add(m.id);
    }
  }
}

/** True for an Ollama model that runs on ollama.com rather than this Mac. */
export function isOllamaCloudModel(model: string | null | undefined): boolean {
  if (isOllamaCloudTag(model)) return true;
  return typeof model === "string" && remoteOllamaModels.has(model);
}

/**
 * Where a backend/model pair runs. "remote" = data leaves this Mac;
 * "unknown" = a custom backend whose host is not registered or parseable.
 * For custom backends `model` carries the backend id (the picker convention).
 */
export function modelLocation(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): "local" | "remote" | "unknown" {
  if (backend === "openrouter") return "remote";
  if (backend === "custom") {
    const url = baseUrl ?? customBackendBaseUrl(model);
    const cls = classifyInferenceHost(url);
    if (cls === null) return "unknown";
    return cls;
  }
  if (backend === "mlx" || backend === "native") return "local";
  // "ollama" and the unset/unknown default both run through the Ollama daemon.
  return isOllamaCloudModel(model) ? "remote" : "local";
}

/**
 * Privacy test: true when content sent to this model may leave the Mac. An
 * unclassifiable custom backend counts as cloud, so private context is never
 * sent on a guess.
 */
export function isCloudModel(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): boolean {
  return modelLocation(backend, model, baseUrl) !== "local";
}

/** Short human label for who receives a request ("ollama.com", "OpenRouter"…). */
export function cloudProviderLabel(
  backend: string | null | undefined,
  model: string | null | undefined,
): string {
  if (backend === "openrouter") return "OpenRouter";
  if (backend === "custom") {
    const name = customBackendNames.get(model ?? "");
    const url = customBackendBaseUrl(model);
    let host: string | null = null;
    try {
      host = url ? new URL(url).host : null;
    } catch {
      host = null;
    }
    if (name && host) return `${name} (${host})`;
    return name ?? host ?? "a custom backend";
  }
  if (isOllamaCloudModel(model)) return "Ollama Cloud (ollama.com)";
  return "this Mac";
}
