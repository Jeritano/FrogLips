/* Questions the model asks the user. Each one is shown in the window whose run
 * asked it, one at a time in the order asked, and withdrawn when that run
 * stops. The native side holds the answer channel under the same id. */

import { api } from "../tauri-api";
import { looksLikeSecret } from "../memory-client";
import type { RunOrigin } from "./types";

/** Limits the native side also enforces, in bytes. */
export const QUESTION_MAX_BYTES = 4096;
export const HINT_MAX_BYTES = 512;
export const ANSWER_MAX_BYTES = 16 * 1024;

/** Questions one run may ask; a subagent counts as its own run. */
export const MAX_QUESTIONS_PER_RUN = 10;

/** Error text the native side returns when the user chose not to answer. */
const DECLINED = "ask_user_declined";

export interface PendingQuestion {
  id: string;
  question: string;
  hint: string | null;
  origin?: RunOrigin;
}

export type AskOutcome =
  | { kind: "answer"; text: string }
  | { kind: "declined" }
  | { kind: "stopped" };

let queue: readonly PendingQuestion[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly PendingQuestion[]): void {
  queue = next;
  for (const l of listeners) l();
}

function remove(id: string): void {
  if (queue.some((q) => q.id === id)) publish(queue.filter((q) => q.id !== id));
}

export function subscribeQuestions(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Questions waiting in this window, oldest first. */
export function pendingQuestions(): readonly PendingQuestion[] {
  return queue;
}

function newQuestionId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return `ask-${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * Ask the user and wait. Resolves "stopped" as soon as `signal` fires, and
 * the question leaves the screen at the same moment.
 */
export async function askUser(
  question: string,
  hint: string | null,
  opts: { signal?: AbortSignal | null; origin?: RunOrigin } = {},
): Promise<AskOutcome> {
  const { signal, origin } = opts;
  if (signal?.aborted) return { kind: "stopped" };
  if (!question.trim()) throw new Error("question must not be empty");
  if (byteLength(question) > QUESTION_MAX_BYTES) {
    throw new Error(`question too long (limit ${QUESTION_MAX_BYTES} bytes)`);
  }
  if (hint && byteLength(hint) > HINT_MAX_BYTES) {
    throw new Error(`hint too long (limit ${HINT_MAX_BYTES} bytes)`);
  }
  const id = newQuestionId();
  const waiting = api.agentAskUser(id, question, hint ?? undefined);
  publish([...queue, { id, question, hint, origin }]);
  let stopped = false;
  const onAbort = () => {
    stopped = true;
    remove(id);
    void api.agentAskUserCancel(id).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const text = await waiting;
    return stopped ? { kind: "stopped" } : { kind: "answer", text };
  } catch (e) {
    if (stopped || signal?.aborted) return { kind: "stopped" };
    if (String(e).includes(DECLINED)) return { kind: "declined" };
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    remove(id);
  }
}

/** Send the user's answer. Throws when the question is no longer waiting. */
export async function answerQuestion(id: string, answer: string): Promise<void> {
  if (!answer.trim()) throw new Error("The answer is empty.");
  if (byteLength(answer) > ANSWER_MAX_BYTES) {
    throw new Error(`The answer is too long (limit ${ANSWER_MAX_BYTES} bytes).`);
  }
  try {
    await api.agentAskUserReply(id, answer);
  } finally {
    remove(id);
  }
}

/** The user chose not to answer. */
export async function declineQuestion(id: string): Promise<void> {
  remove(id);
  await api.agentAskUserCancel(id);
}

/**
 * True when an answer looks like a password, key, token or one-time code,
 * so the window asks once more before sending it.
 */
export function answerLooksSensitive(answer: string): boolean {
  const t = answer.trim();
  if (looksLikeSecret(t)) return true;
  // A one-time code on its own.
  if (/^\d{4,10}$/.test(t.replace(/[\s-]/g, ""))) return true;
  // One long run of letters and digits with no spaces: a key or token.
  if (/^[A-Za-z0-9_\-+/=.:]{20,}$/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t)) {
    return true;
  }
  return /\b(?:password|passcode|passphrase|api[\s_-]?key|secret|token)\b\s*(?:is|=|:)/i.test(t);
}

/** Questions asked per run, keyed by the run's signal. */
const askedPerRun = new WeakMap<AbortSignal, number>();

/** Count one more question for the run; false once the run is over its limit. */
export function takeQuestionSlot(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return true;
  const n = (askedPerRun.get(signal) ?? 0) + 1;
  askedPerRun.set(signal, n);
  return n <= MAX_QUESTIONS_PER_RUN;
}
