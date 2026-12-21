/**
 * Stands in for the Rust Hugging Face commands in component tests. Each
 * request is recorded as the URL the Rust side builds from it (mirrors
 * `HfModelQuery::url` in commands/huggingface.rs), so tests can assert on the
 * request the app makes.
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

export const hfCalls: string[] = [];

let listAnswer: () => Promise<{ models: unknown[]; total_count: number | null }> =
  async () => ({ models: [], total_count: null });
let filesAnswer: () => Promise<unknown[]> = async () => [];

/** Reset the recorded calls and set what the commands answer. */
export function setHfAnswers(opts: {
  models?: unknown[];
  total?: number | null;
  files?: unknown[];
  /** Never answer the model list (for abort tests). */
  hang?: boolean;
  /** Fail the model list with this message, as the command does on an error
   *  status. */
  error?: string;
}): void {
  hfCalls.length = 0;
  const { error } = opts;
  listAnswer = opts.hang
    ? () => new Promise(() => {})
    : error !== undefined
      ? async () => {
          throw new Error(error);
        }
      : async () => ({ models: opts.models ?? [], total_count: opts.total ?? null });
  filesAnswer = async () => opts.files ?? [];
}

export function hfUrl(q: HfModelQuery): string {
  const p = new URLSearchParams();
  if (q.sort) {
    p.set("sort", q.sort);
    p.set("direction", "-1");
  }
  p.set("limit", String(Math.min(Math.max(q.limit ?? 0, 1), 100)));
  if ((q.offset ?? 0) > 0) p.set("offset", String(q.offset));
  if (q.search?.trim()) p.set("search", q.search.trim());
  if (q.task) p.set("pipeline_tag", q.task);
  if (q.filter?.length) p.set("filter", q.filter.join(","));
  if (q.inference) p.set("inference", "warm");
  if (q.full) p.set("full", "true");
  return `https://huggingface.co/api/models?${p.toString()}`;
}

export function hfListModels(q: HfModelQuery, signal?: AbortSignal) {
  hfCalls.push(hfUrl(q));
  return abortable(listAnswer(), signal);
}

export function hfRepoFiles(repo: string, signal?: AbortSignal) {
  hfCalls.push(`https://huggingface.co/api/models/${repo}/tree/main`);
  return abortable(filesAnswer(), signal);
}
