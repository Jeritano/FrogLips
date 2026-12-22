import {
  isCloudModel,
  modelLocation,
  registerCustomBackendHosts,
} from "./model-locality";
import { resolveModelLocality } from "./model-locality-resolve";
import { api, type OllamaServiceStatus } from "./tauri-api";

/* ── Local-inference admission control (item 1) ─────────────────────────────
 *
 * A small FIFO semaphore that bounds how many LOCAL inference network calls run
 * concurrently. The problem it solves: with subagents (item 2) and flows, many
 * agent loops can be in flight at once, each issuing a streaming chat request to
 * the SAME local backend (one Ollama daemon / one MLX server / one GPU). Firing
 * them all at once thrashes the single device — KV cache churn, context reloads,
 * and wildly variable latency. Serializing the actual network calls (default
 * permits = 1) keeps local decode fast and predictable while the agent loops
 * still interleave their non-inference work (tool calls, file IO) freely.
 *
 * CLOUD routes bypass the gate entirely — they run on the provider's infra, so
 * there's no local device to protect and gating them would needlessly serialize
 * independent cloud requests. Bypass is decided at the CALL SITE (see
 * `shouldBypassInferenceGate`), which runs the network call un-gated.
 *
 * ── Deadlock safety (the critical correctness property) ──────────────────────
 * A permit is acquired ONLY around a single network call — NEVER held across a
 * full `runAgentLoop`. A parent agent loop releases its permit between turns
 * (the gate wraps the per-attempt dispatch, not the loop), so when the parent
 * spawns a child subagent and awaits it, the parent is NOT holding a permit at
 * that point. The child's own turns can therefore acquire the permit and make
 * progress. With permits = 1 and the permit scoped to the bare network call,
 * there is no parent→child hold-and-wait: the only place a permit is held is
 * inside `withInferenceSlot(fn)`, and `fn` is always just the dispatch, which
 * does not itself await a child loop. This invariant is enforced by placement,
 * not by the gate — keep the two chokepoints scoped to the network call only.
 */

/** Default local-inference permits — serialize local inference by default so a
 *  fan-out doesn't thrash one GPU/CPU. */
export const DEFAULT_INFERENCE_PERMITS = 1;

/** Module-init slot count. Settings are async (IPC), so this is the static
 *  default; `inferenceGate.setPermits(...)` reconfigures it once settings load
 *  (wired from `inference_permits` in useChatSend, like the subagent budget). */
export function resolveSlots(): number {
  return DEFAULT_INFERENCE_PERMITS;
}

/**
 * FIFO counting semaphore with abort-aware acquisition. `permits >= 1`. Waiters
 * are served strictly in arrival order; a waiter whose AbortSignal fires while
 * queued is removed and its acquire rejects, so a cancelled run never holds up
 * the queue or later squats a permit.
 */
export class InferenceGate {
  private permits: number;
  private capacity: number;
  /** Live count of granted-but-not-released permits. Tracked explicitly because
   *  a shrink (`setPermits` down) floors `permits` at 0 without preempting
   *  in-flight holders, so `capacity - permits` can UNDER-count true in-flight
   *  while the gate is transiently over-subscribed. `release()` consults this to
   *  avoid handing a permit to a waiter while still over capacity. */
  private inFlight = 0;
  /** Pending waiters in arrival order. Each entry can be `settle`d (granted) or
   *  removed (aborted). */
  private queue: Array<{
    resolve: () => void;
    reject: (e: unknown) => void;
    onAbort?: () => void;
    signal?: AbortSignal;
  }> = [];

  constructor(permits: number = DEFAULT_INFERENCE_PERMITS) {
    const p = Number.isFinite(permits) ? Math.max(1, Math.floor(permits)) : 1;
    this.permits = p;
    this.capacity = p;
  }

  /** Current free permits — exposed for tests / diagnostics. */
  available(): number {
    return this.permits;
  }

  /** Number of queued waiters — exposed for tests / diagnostics. */
  waiting(): number {
    return this.queue.length;
  }

  /**
   * Reconfigure the permit count (from settings). Grows/shrinks capacity; when
   * growing, any newly-available permits immediately wake queued waiters in FIFO
   * order. Shrinking never preempts an in-flight holder — it just lowers future
   * capacity (free permits floor at 0). No-op for non-finite values.
   */
  setPermits(next: number): void {
    if (!Number.isFinite(next)) return;
    const target = Math.max(1, Math.floor(next));
    const delta = target - this.capacity;
    this.capacity = target;
    this.permits = Math.max(0, this.permits + delta);
    // Wake as many FIFO waiters as we now have permits for.
    this.drain();
  }

  /**
   * Acquire one permit. Resolves immediately if a permit is free; otherwise
   * queues FIFO and resolves when granted. If `signal` is already aborted, or
   * aborts WHILE queued, the returned promise rejects with the abort reason and
   * the waiter is removed from the queue (it never later squats a permit).
   *
   * IMPORTANT: a fulfilled acquire MUST be paired with exactly one `release()`.
   * Prefer `withInferenceSlot`, which pairs them for you on every exit path.
   */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    if (this.permits > 0) {
      this.permits -= 1;
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry: {
        resolve: () => void;
        reject: (e: unknown) => void;
        onAbort?: () => void;
        signal?: AbortSignal;
      } = { resolve, reject, signal };
      if (signal) {
        entry.onAbort = () => {
          // Remove this waiter from the queue and reject. A permit is NOT
          // consumed — the abort happened while still queued.
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) this.queue.splice(idx, 1);
          signal.removeEventListener("abort", entry.onAbort!);
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  /**
   * Release one permit. If a waiter is queued AND we're at/below capacity, the
   * permit is handed directly to the next FIFO waiter (no transient permit bump
   * that a barging caller could steal). Otherwise the free count increments
   * (capped at capacity).
   *
   * The over-capacity guard matters after a shrink: `setPermits` down never
   * preempts an in-flight holder, so the gate can be transiently over-subscribed
   * (more in-flight than capacity) with a waiter queued. Handing the freed slot
   * to that waiter would run it ALONGSIDE the still-in-flight over-capacity
   * holder, momentarily exceeding capacity and violating the serialize-local-
   * inference guarantee. Instead we drop the freed slot here (the over-capacity
   * drains) and leave the waiter queued; once in-flight falls below capacity a
   * later release hands off normally.
   */
  release(): void {
    if (this.inFlight > 0) this.inFlight -= 1;
    // Only hand off while NOT over-subscribed; otherwise let the excess drain.
    if (this.inFlight < this.capacity) {
      const next = this.queue.shift();
      if (next) {
        if (next.onAbort && next.signal) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        // Hand the permit straight over — do NOT bump `permits` first, so an
        // un-queued `acquire()` racing this release can't jump the FIFO line.
        this.inFlight += 1;
        next.resolve();
        return;
      }
    }
    if (this.permits < this.capacity) this.permits += 1;
  }

  /** Wake queued waiters up to the number of free permits (used after a grow).
   *  Mirrors `release()`'s over-capacity guard: never grant past `capacity`.
   *  A shrink floors `permits` at 0 without preempting in-flight holders, so a
   *  later grow can set `permits > 0` while `inFlight` is still >= `capacity`
   *  (transiently over-subscribed). Draining unconditionally on `permits` alone
   *  would then wake a waiter alongside the over-capacity holders, pushing
   *  `inFlight` past `capacity` and breaking the serialize-local-inference
   *  guarantee. Gating on `inFlight < capacity` too keeps the counter bounded. */
  private drain(): void {
    while (
      this.permits > 0 &&
      this.inFlight < this.capacity &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()!;
      if (next.onAbort && next.signal) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      this.permits -= 1;
      this.inFlight += 1;
      next.resolve();
    }
  }
}

/**
 * Run `fn` while holding exactly one inference permit. Acquires (abort-aware,
 * FIFO), runs `fn`, and releases on EVERY exit path (resolve, reject, or an
 * abort that fires during acquisition). If the signal aborts while queued, `fn`
 * never runs and no permit is leaked.
 *
 * Scope `fn` to the bare network call only — never wrap a full `runAgentLoop`
 * (see the deadlock-safety note at the top of this file).
 */
export async function withInferenceSlot<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  gate: InferenceGate = inferenceGate,
): Promise<T> {
  await gate.acquire(signal); // throws if aborted while queued — no permit held
  try {
    return await fn();
  } finally {
    gate.release();
  }
}

/** Abort reason as a thrown value, preferring the signal's own reason. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("aborted", "AbortError");
}

/**
 * Whether a given model/backend should BYPASS the inference gate (run un-gated).
 * CLOUD routes run on the provider's infra, so there is no local device to
 * protect. Locality comes from the shared `modelLocation` test; a custom backend
 * whose host cannot be classified is gated (protect the local device).
 */
export function shouldBypassInferenceGate(
  model: string | undefined | null,
  backend: string | undefined | null,
  baseUrl?: string | null,
): boolean {
  return modelLocation(backend, model, baseUrl) === "remote";
}

export { registerCustomBackendHosts };

/** The process-wide inference gate. Local routes share this single instance so
 *  the budget is global across chat-agent, flows, and all subagents. */
export const inferenceGate = new InferenceGate(resolveSlots());

/* ── Ollama Cloud models while a proxy is set ─────────────────────────────────
 *
 * An Ollama Cloud model is answered by ollama.com, and that request is made by
 * the Ollama service with whatever proxy the service was started with. Only the
 * service Froglips started with the proxy in effect is known to use it; any
 * other one (such as the Ollama app) sends from the real IP address. So while
 * a proxy is set, a chat with such a model goes ahead only when that service is
 * current, or when a person agreed for this session (per proxy setting).
 * Nobody to ask = refused. While outbound is held it is always refused.
 * Every Ollama chat call site goes through `admitOllamaCloudChat`, which
 * first has the program on Ollama's port checked (see `admitOllamaListener`).
 */

/** A request to Ollama that was not sent because the program on its port is
 *  not the Ollama Froglips trusts, or nothing listens there; the message says
 *  why and what to do. */
export class OllamaListenerRefused extends Error {
  /** Nothing listened on Ollama's port (it may be starting again). */
  readonly notListening: boolean;
  constructor(message: string, notListening = false) {
    super(message);
    this.name = "OllamaListenerRefused";
    this.notListening = notListening;
  }
}

/** The native check's refusal: `{ notListening, message }`, or any error. */
function listenerRefusal(e: unknown): OllamaListenerRefused {
  if (e && typeof e === "object" && !(e instanceof Error)) {
    const r = e as { notListening?: unknown; message?: unknown };
    if (typeof r.message === "string") {
      return new OllamaListenerRefused(
        r.message || "Not sent to Ollama.",
        r.notListening === true,
      );
    }
  }
  const why = e instanceof Error ? e.message : String(e);
  return new OllamaListenerRefused(why || "Not sent to Ollama.");
}

/** Throws `OllamaListenerRefused` unless the program listening on Ollama's
 *  port is Ollama, installed where the agent sandbox cannot change it and not
 *  started from inside that sandbox; also when nothing listens there
 *  (`notListening`). A failed check refuses. Call it right before each
 *  request: the verdict is for the moment it is given. */
export async function admitOllamaListener(): Promise<void> {
  let refused: OllamaListenerRefused | null = null;
  try {
    await api.ollamaListenerCheck();
  } catch (e) {
    refused = listenerRefusal(e);
  }
  if (refused) throw refused;
}

/** A chat with an Ollama Cloud model that was not sent; the message says why. */
export class OllamaCloudRouteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OllamaCloudRouteRefused";
  }
}

/** What a person is asked before an Ollama Cloud chat goes out without the
 *  proxy. */
export interface OllamaCloudQuestion {
  model: string;
  /** Why the request would not use the proxy, from the native status. */
  reason: string;
}

/** Shows the question and resolves with the person's answer; resolves false
 *  when `signal` aborts (everyone waiting for it stopped). */
export type OllamaCloudAsker = (
  question: OllamaCloudQuestion,
  signal: AbortSignal,
) => Promise<boolean>;

let cloudAsker: OllamaCloudAsker | null = null;
/** Proxy settings (by hash) a person allowed Ollama Cloud chats for. */
const approvedProxies = new Set<string>();
let pendingQuestion: {
  key: string;
  answer: Promise<boolean>;
  waiters: number;
  withdraw: AbortController;
} | null = null;

/** Register the window's dialog for the question. Returns the unregister fn.
 *  Without one, nothing can be asked and such chats are refused. */
export function setOllamaCloudAsker(fn: OllamaCloudAsker): () => void {
  cloudAsker = fn;
  return () => {
    if (cloudAsker === fn) cloudAsker = null;
  };
}

/** Forget the answers given this session (tests; a changed proxy setting gets
 *  its own answer anyway). */
export function forgetOllamaCloudApprovals(): void {
  approvedProxies.clear();
  pendingQuestion?.withdraw.abort();
  pendingQuestion = null;
}

function refusal(model: string, reason: string): OllamaCloudRouteRefused {
  const where =
    modelLocation("ollama", model) === "remote"
      ? "runs on Ollama Cloud"
      : "may run on Ollama Cloud (Froglips could not confirm it runs on this Mac)";
  return new OllamaCloudRouteRefused(`Not sent: "${model}" ${where}, and ${reason}`);
}

/** Ask once for everyone waiting on the same proxy setting. */
function askOnce(
  key: string,
  question: OllamaCloudQuestion,
  ask: OllamaCloudAsker,
): NonNullable<typeof pendingQuestion> {
  if (pendingQuestion && pendingQuestion.key === key) return pendingQuestion;
  pendingQuestion?.withdraw.abort();
  const withdraw = new AbortController();
  const answer = ask(question, withdraw.signal)
    .catch(() => false)
    .then((ok) => {
      if (ok && !withdraw.signal.aborted) approvedProxies.add(key);
      if (pendingQuestion?.answer === answer) pendingQuestion = null;
      return ok && !withdraw.signal.aborted;
    });
  pendingQuestion = { key, answer, waiters: 0, withdraw };
  return pendingQuestion;
}

/**
 * Before an Ollama chat with `model`: throws `OllamaListenerRefused` when the
 * program on Ollama's port is not the Ollama Froglips trusts, and
 * `OllamaCloudRouteRefused` when the model runs on Ollama Cloud and the
 * request would not go through the proxy that is set. `askPerson` = a person
 * is at this window and can answer; they are asked once per session and proxy
 * setting. Models known to run on this Mac pass without the proxy check; one
 * whose location is unknown is checked.
 */
export async function admitOllamaCloudChat(
  model: string | null | undefined,
  opts: { askPerson?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  await admitOllamaListener();
  if (!model) return;
  // A model whose location cannot be learned is checked like a cloud model.
  await resolveModelLocality("ollama", model);
  if (!isCloudModel("ollama", model)) return;
  let status: OllamaServiceStatus;
  try {
    status = await api.ollamaServiceStatus();
  } catch (e) {
    throw refusal(
      model,
      `Froglips could not check whether the Ollama service uses the proxy (${String(e)}).`,
    );
  }
  const reason = status?.cloud_bypass;
  if (!reason) return;
  if (status.held) throw refusal(model, reason);
  const key = status.proxy_id ?? "";
  if (approvedProxies.has(key)) return;
  const ask = cloudAsker;
  if (!opts.askPerson || !ask) throw refusal(model, reason);
  if (opts.signal?.aborted) throw refusal(model, reason);

  const q = askOnce(key, { model, reason }, ask);
  q.waiters += 1;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
  let ok: boolean;
  try {
    ok = await Promise.race([q.answer, aborted]);
  } finally {
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    q.waiters -= 1;
    // Nobody waits for the answer any more: take the question down.
    if (q.waiters === 0 && pendingQuestion === q) {
      q.withdraw.abort();
      pendingQuestion = null;
    }
  }
  if (!ok) throw refusal(model, reason);
  // The answer covers the proxy setting it was asked about. Check the setting
  // in effect now: a hold refuses, another proxy setting is asked about.
  await admitOllamaCloudChat(model, opts);
}
