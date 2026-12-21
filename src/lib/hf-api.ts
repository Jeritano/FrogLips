import { api } from "./tauri-api";

/** Public site address, for links and for building catalog URLs in tests. */
export const HF_ORIGIN = "https://huggingface.co";

export interface HfAnswer<T> {
  data: T;
  /** The `x-total-count` header, when Hugging Face sends one. */
  totalCount: number | null;
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

/**
 * GETs a Hugging Face model-catalog route (a path starting `/api/models`)
 * through the app, so the proxy setting applies. Throws `HF API <status>` on
 * an error status, and an AbortError as soon as `signal` aborts.
 */
export async function hfGet<T>(
  path: string,
  signal?: AbortSignal,
): Promise<HfAnswer<T>> {
  if (signal?.aborted) throw abortError();
  const call = api.hfApiGet(path);
  const res = signal
    ? await Promise.race([
        call,
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(abortError()), {
            once: true,
          }),
        ),
      ])
    : await call;
  if (res.status < 200 || res.status > 299) {
    throw new Error(`HF API ${res.status}`);
  }
  return { data: res.body as T, totalCount: res.total_count };
}
