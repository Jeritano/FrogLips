import type { RequestCover } from "../types";
import { api } from "./tauri-api";

/** How often an open approval request looks for a window over it. */
export const COVER_CHECK_MS = 400;
/** Longest a look may take before it counts as nothing found. */
const LOOK_MAX_MS = 1000;

/**
 * The program an agent's command started that has a window over `el`, or null.
 * Null too when that cannot be found out, so a request can always be answered.
 */
export async function windowOver(el: Element): Promise<RequestCover | null> {
  const { innerWidth: w, innerHeight: h } = window;
  if (!(w > 0 && h > 0)) return null;
  const r = el.getBoundingClientRect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOOK_MAX_MS);
  });
  try {
    const look = Promise.resolve().then(() =>
      api.agentRequestCover(r.left / w, r.top / h, r.width / w, r.height / h),
    );
    return (await Promise.race([look, late])) ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
