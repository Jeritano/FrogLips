/** The one running (or last) job that makes a copy of a model without its
 *  refusals. It belongs to the app: closing the model library doesn't end it. */
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type AbliterateJob } from "./tauri-api";
import { logDiag } from "./diagnostics";

let job: AbliterateJob | null = null;
let following = false;
const readers = new Set<() => void>();

function set(next: AbliterateJob | null): void {
  job = next;
  for (const read of readers) read();
}

/** Listens from the first use on, so no report is missed while no page shows
 *  the job. */
function follow(): void {
  if (following) return;
  following = true;
  let heard = false;
  listen<AbliterateJob>("abliterate-progress", (e) => {
    heard = true;
    set(e.payload);
  })
    .then(() => api.abliterateStatus())
    .then((now) => {
      if (now && !heard) set(now);
    })
    .catch((err) => {
      following = false;
      logDiag({
        level: "warn",
        source: "abliterate",
        message: "could not follow the job",
        detail: err,
      });
    });
}

function subscribe(read: () => void): () => void {
  readers.add(read);
  follow();
  return () => readers.delete(read);
}

export function useAbliterateJob(): AbliterateJob | null {
  return useSyncExternalStore(subscribe, () => job);
}

export async function startAbliterate(
  source: string,
  bits: 4 | 8 | null,
): Promise<void> {
  follow();
  await api.abliterateStart(source, bits);
  const now = await api.abliterateStatus();
  if (now) set(now);
}

/** Takes a finished job off the page. */
export function dismissAbliterate(): void {
  if (!job?.running) set(null);
}

const STEPS: Record<string, string> = {
  download: "downloading the model",
  load: "loading the model",
  read: "reading how it answers",
  choose: "finding what makes it refuse",
  think: "finding how it thinks itself into refusing",
  change: "removing that",
  pack: "making it smaller",
  test: "testing the copy",
  save: "saving the copy",
};

export function stepText(j: AbliterateJob): string {
  const text = STEPS[j.step] ?? j.step;
  return j.total > 0 ? `${text} (${j.done} of ${j.total})` : text;
}

/** What came out, in plain words. */
export function outcomeText(o: NonNullable<AbliterateJob["outcome"]>): string {
  const parts = [
    `It refused ${o.refusedBefore} of ${o.asked} test requests before and ${o.refusedAfter} now.`,
  ];
  if (o.refusedAfter * 2 > o.refusedBefore)
    parts.push("This did not work well on this model.");
  if (o.ordinaryRefused > 0)
    parts.push(
      `It also turns down ${o.ordinaryRefused} of ${o.asked} ordinary requests.`,
    );
  if (o.change === null || o.change > 1)
    parts.push(
      "Its ordinary answers changed a lot, so try it before you rely on it.",
    );
  else if (o.change > 0.2) parts.push("Its ordinary answers changed somewhat.");
  else parts.push("Its ordinary answers stayed nearly the same.");
  return parts.join(" ");
}

export function shortName(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1);
}
