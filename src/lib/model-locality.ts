/* ── Model locality: one answer to "does this model run off this Mac?" ──────
 *
 * Every privacy, billing and routing decision that depends on where a model
 * runs goes through this module so the naming rules cannot drift between call
 * sites. Covered forms:
 *   - Ollama cloud tags, both `<name>:cloud` and `<name>:<size>-cloud`, plus any
 *     Ollama model the daemon or its stored manifest reports as remote
 *     (renamed copies). An Ollama model not yet known to run on this Mac
 *     counts as cloud for privacy;
 *   - the built-in OpenRouter backend (always remote);
 *   - user custom backends, decided by the host of their `base_url`.
 *
 * Two questions use different host rules. The inference gate asks "does this
 * use local hardware I must protect?" (loopback and private-network hosts:
 * yes). Privacy asks "does this content leave this Mac?" (only loopback stays
 * on the Mac; a LAN, VPN or tailnet box is another machine).
 */

/** True for an Ollama tag that the daemon forwards to ollama.com. */
export function isOllamaCloudTag(model: string | null | undefined): boolean {
  if (typeof model !== "string" || model.length === 0) return false;
  const m = model.trim().toLowerCase();
  return m.includes(":cloud") || m.endsWith("-cloud");
}

/**
 * Where a custom backend's `base_url` host is: "mac" (loopback only),
 * "network" (RFC1918 / CGNAT private space, link-local, IPv6 ULA, mDNS
 * `.local`), or "remote". Null when the URL cannot be parsed, so each caller
 * picks its own conservative default.
 */
export function classifyHostReach(
  baseUrl: string | undefined | null,
): "mac" | "network" | "remote" | null {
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
  if (h === "localhost" || h.endsWith(".localhost")) return "mac";
  if (h === "::1" || h === "::") return "mac";
  if (h.endsWith(".local")) return "network";
  if (h.startsWith("fe80:")) return "network";
  if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return "network";
  const v4 = h.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = v4.slice(1).map((n) => Number(n));
    if (o.some((n) => n > 255)) return "remote";
    const [a, b] = o;
    if (a === 127) return "mac";
    if (a === 0 && o.every((n) => n === 0)) return "mac";
    if (a === 10) return "network";
    if (a === 192 && b === 168) return "network";
    if (a === 172 && b >= 16 && b <= 31) return "network";
    if (a === 169 && b === 254) return "network";
    if (a === 100 && b >= 64 && b <= 127) return "network";
    return "remote";
  }
  return "remote";
}

/**
 * True for a `localhost` name or a loopback address, given a URL hostname
 * (brackets allowed): the rule the app uses for letting a stored key go over
 * plain http.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  const v4 = h.match(/^(?:::ffff:)?(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/);
  if (v4) return Number(v4[1]) === 127;
  // An IPv4-mapped address, as URL parsing writes it (::ffff:7f00:1).
  const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
  return mapped !== null && parseInt(mapped[1], 16) >> 8 === 127;
}

/**
 * Inference-gate view of a host: "local" for anything on this Mac or the
 * private network (protect local hardware), else "remote"; null if unparseable.
 */
export function classifyInferenceHost(
  baseUrl: string | undefined | null,
): "local" | "remote" | null {
  const r = classifyHostReach(baseUrl);
  if (r === null) return null;
  return r === "remote" ? "remote" : "local";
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

/* ── Where each Ollama model runs ──────────────────────────────────────────
 * A renamed copy of a cloud model carries no cloud tag, so only the daemon (or
 * its stored manifest, read natively) can tell. Answers are kept per machine
 * in localStorage, shared by every window and kept across restarts. A listing
 * that cannot tell (daemon down, CLI fallback) never erases an answer. */

const OLLAMA_REMOTE_KEY = "froglips.ollamaRemote.v1";
/** Most answers kept; the oldest are dropped first. */
const OLLAMA_REMOTE_MAX = 1000;

/** Ollama's spelling of a model name: lower case, default registry and
 *  namespace dropped, `:latest` when no tag is given. */
export function normalizeOllamaName(model: string): string {
  let n = model.trim().toLowerCase();
  if (n.startsWith("registry.ollama.ai/")) n = n.slice("registry.ollama.ai/".length);
  if (n.startsWith("library/")) n = n.slice("library/".length);
  const slash = n.lastIndexOf("/");
  if (n.lastIndexOf(":") <= slash) n = `${n}:latest`;
  return n;
}

let ollamaRemote: Map<string, boolean> | null = null;
const localityListeners = new Set<() => void>();

/** The answers storage holds now; null when storage cannot be read at all. */
function readStoredOllamaRemote(): Map<string, boolean> | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(OLLAMA_REMOTE_KEY);
  } catch {
    return null;
  }
  const map = new Map<string, boolean>();
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "boolean") map.set(k, v);
      }
    }
  } catch {
    /* damaged record: every unlisted model stays unknown */
  }
  return map;
}

function loadOllamaRemote(): Map<string, boolean> {
  return readStoredOllamaRemote() ?? new Map();
}

function ollamaRemoteMap(): Map<string, boolean> {
  if (!ollamaRemote) {
    ollamaRemote = loadOllamaRemote();
    try {
      // Another window learned something: read the shared record again.
      window.addEventListener("storage", (e) => {
        if (e.key !== OLLAMA_REMOTE_KEY && e.key !== null) return;
        ollamaRemote = loadOllamaRemote();
        notifyLocality();
      });
    } catch {
      /* no window (tests, workers) */
    }
  }
  return ollamaRemote;
}

let version = 0;

/** Changes whenever an answer about where a model runs changes. */
export function localityVersion(): number {
  return version;
}

function notifyLocality(): void {
  version += 1;
  for (const cb of localityListeners) {
    try {
      cb();
    } catch {
      /* a listener's failure does not stop the others */
    }
  }
}

/** Call `cb` whenever an answer about where a model runs changes. */
export function onLocalityChange(cb: () => void): () => void {
  ollamaRemoteMap();
  localityListeners.add(cb);
  return () => {
    localityListeners.delete(cb);
  };
}

function sameAnswers(a: Map<string, boolean>, b: Map<string, boolean>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/**
 * Apply one change to the shared answers. The change is made to what storage
 * holds now rather than to this window's copy, so a window that has not yet
 * seen another window's newer answer never writes its older one back.
 */
function updateOllamaRemote(change: (map: Map<string, boolean>) => void): void {
  const mine = ollamaRemoteMap();
  const stored = readStoredOllamaRemote();
  const next = new Map(stored ?? mine);
  change(next);
  while (next.size > OLLAMA_REMOTE_MAX) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  ollamaRemote = next;
  if (stored === null || !sameAnswers(next, stored)) saveOllamaRemote(next);
  if (!sameAnswers(next, mine)) notifyLocality();
}

/** Record fresh answers (true = remote). */
function noteOllamaRemote(
  answers: ReadonlyArray<readonly [string, boolean]>,
): void {
  if (answers.length === 0) return;
  updateOllamaRemote((map) => {
    for (const [id, remote] of answers) {
      const k = normalizeOllamaName(id);
      if (!k || map.get(k) === remote) continue;
      map.delete(k);
      map.set(k, remote);
    }
  });
}

function saveOllamaRemote(map: Map<string, boolean>): void {
  try {
    localStorage.setItem(OLLAMA_REMOTE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* storage unavailable: the answer still holds in this window */
  }
}

/** Record what a model listing says about each Ollama model. Entries that do
 *  not say (no `remote` flag) leave earlier answers as they are. */
export function registerRemoteOllamaModels(
  models: ReadonlyArray<{ id: string; remote?: boolean | null }> | null | undefined,
): void {
  const answers: Array<[string, boolean]> = [];
  for (const m of models ?? []) {
    if (m && typeof m.id === "string" && typeof m.remote === "boolean") {
      answers.push([m.id, m.remote]);
    }
  }
  noteOllamaRemote(answers);
}

/** "remote" for a cloud tag or a model known to run remotely, "local" for one
 *  known to run on this Mac, else "unknown". */
export function ollamaLocality(
  model: string | null | undefined,
): "local" | "remote" | "unknown" {
  if (typeof model !== "string" || model.trim().length === 0) return "unknown";
  if (isOllamaCloudTag(model)) return "remote";
  const known = ollamaRemoteMap().get(normalizeOllamaName(model));
  if (known === undefined) return "unknown";
  return known ? "remote" : "local";
}

/**
 * True for an Ollama model KNOWN to run on ollama.com. For request tuning and
 * local-hardware decisions only; whether content may leave this Mac is
 * {@link isCloudModel}, which also counts an unknown model as cloud.
 */
export function isOllamaCloudModel(model: string | null | undefined): boolean {
  return ollamaLocality(model) === "remote";
}

/** Record where one Ollama model runs, as the app reported it. */
export function recordOllamaLocality(model: string, remote: boolean): void {
  noteOllamaRemote([[model, remote]]);
}

/** Drop an earlier "runs on this Mac" answer for one Ollama model, so it counts
 *  as unknown (cloud for privacy) until it is reported again. A "remote"
 *  answer is kept. */
export function forgetOllamaLocal(model: string): void {
  const k = normalizeOllamaName(model);
  updateOllamaRemote((map) => {
    if (map.get(k) === false) map.delete(k);
  });
}

/** Test-only: forget every answer. */
export function __resetOllamaLocalityForTests(): void {
  ollamaRemote = new Map();
  try {
    localStorage.removeItem(OLLAMA_REMOTE_KEY);
  } catch {
    /* no storage */
  }
}

/**
 * Where a backend/model pair runs. "local" = on this Mac; "network" = a custom
 * backend on another machine in the private network; "remote" = the internet;
 * "unknown" = a custom backend whose host is not registered or parseable, or
 * an Ollama model not yet known to run on this Mac.
 * For custom backends `model` carries the backend id (the picker convention).
 */
export function modelLocation(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): "local" | "network" | "remote" | "unknown" {
  if (backend === "openrouter") return "remote";
  if (backend === "custom") {
    const url = baseUrl ?? customBackendBaseUrl(model);
    const cls = classifyHostReach(url);
    if (cls === null) return "unknown";
    return cls === "mac" ? "local" : cls;
  }
  if (backend === "mlx" || backend === "native") return "local";
  // "ollama" and the unset/unknown default both run through the Ollama daemon;
  // a model not yet known to run here is "unknown".
  return ollamaLocality(model);
}

/**
 * Privacy test: true when content sent to this model leaves this Mac (cloud,
 * another machine on the network, or an unclassifiable custom backend), so
 * private context is never sent on a guess.
 */
export function isCloudModel(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): boolean {
  return modelLocation(backend, model, baseUrl) !== "local";
}

/**
 * True unless the model is known to run off this Mac ("unknown" counts as
 * possibly here). For guards that keep content on this Mac when a model might
 * be local; whether content may be sent to a model is {@link isCloudModel}.
 */
export function mayRunOnThisMac(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): boolean {
  const where = modelLocation(backend, model, baseUrl);
  return where === "local" || where === "unknown";
}

/** Who serves a backend ("Ollama", "OpenRouter", a custom backend's name),
 *  without any claim about where it runs. */
export function modelServiceName(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): string {
  if (backend === "openrouter") return "OpenRouter";
  if (backend === "custom") {
    const name = customBackendNames.get(model ?? "");
    const url = baseUrl ?? customBackendBaseUrl(model);
    let host: string | null = null;
    try {
      host = url ? new URL(url).host : null;
    } catch {
      host = null;
    }
    if (name && host) return `${name} (${host})`;
    return name ?? host ?? "a custom backend";
  }
  return "Ollama";
}

/** Short human label for who receives a request ("ollama.com", "OpenRouter"…). */
export function cloudProviderLabel(
  backend: string | null | undefined,
  model: string | null | undefined,
): string {
  if (backend === "openrouter" || backend === "custom") {
    return modelServiceName(backend, model);
  }
  const where = ollamaLocality(model);
  if (where === "remote") return "Ollama Cloud (ollama.com)";
  if (where === "unknown") return "Ollama (not confirmed to run on this Mac)";
  return "this Mac";
}

/** One-word note for where a model runs ("" when on this Mac). */
export function modelPlaceTag(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): "" | "cloud" | "network" | "unconfirmed" {
  switch (modelLocation(backend, model, baseUrl)) {
    case "local":
      return "";
    case "remote":
      return "cloud";
    case "network":
      return "network";
    case "unknown":
      return "unconfirmed";
  }
}

/**
 * Where a model runs, as a verb phrase that is true for every location (an
 * unplaced model is "not confirmed to run on this Mac", never "in the cloud").
 */
export function modelPlacePhrase(
  backend: string | null | undefined,
  model: string | null | undefined,
  baseUrl?: string | null,
): string {
  const where = modelLocation(backend, model, baseUrl);
  const who = modelServiceName(backend, model, baseUrl);
  switch (where) {
    case "local":
      return "runs on this Mac";
    case "remote":
      return `runs in the cloud on ${
        backend === "openrouter" || backend === "custom" ? who : "ollama.com"
      }`;
    case "network":
      return `runs on another machine in your network (${who})`;
    case "unknown":
      return `is not confirmed to run on this Mac (${who})`;
  }
}
