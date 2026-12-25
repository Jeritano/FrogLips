/**
 * Stands in for the Rust Hugging Face commands in component tests and records
 * what the app asked for.
 */
// Types only: this module is loaded from inside mocks of that module.
import type { HfModelQuery } from "../../lib/tauri-api";

function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject);
  });
}

/** Model-list requests, oldest first. */
export const hfQueries: HfModelQuery[] = [];
/** Repos whose files were asked for. */
export const hfFileRequests: string[] = [];

interface Answers {
  models?: unknown[];
  /** Second page; the first then says there is more. */
  more?: unknown[];
  total?: number | null;
  files?: unknown[];
  /** Never answer the model list. */
  hang?: boolean;
  /** Fail the model list with this message. */
  error?: string;
}
let answers: Answers = {};

/** Reset the recorded requests and set what the commands answer. */
export function setHfAnswers(a: Answers): void {
  hfQueries.length = 0;
  hfFileRequests.length = 0;
  answers = a;
}

async function list(q: HfModelQuery) {
  if (answers.hang) return new Promise<never>(() => {});
  if (answers.error !== undefined) throw new Error(answers.error);
  if (q.cursor) return { models: answers.more ?? [], next: null };
  return {
    models: answers.models ?? [],
    next: answers.more ? "page-2" : null,
  };
}

export const hfCommands = {
  hfListModels: (q: HfModelQuery, signal?: AbortSignal) => {
    hfQueries.push(q);
    return abortable(list(q), signal);
  },
  hfCountModels: async () => answers.total ?? null,
  hfFilterOptions: async () => {
    throw new Error("not in tests");
  },
  hfRepoFiles: (repo: string, signal?: AbortSignal) => {
    hfFileRequests.push(repo);
    return abortable(Promise.resolve(answers.files ?? []), signal);
  },
};
