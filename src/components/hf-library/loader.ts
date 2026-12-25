/** Turns the filters on screen into Hugging Face requests. Every filter is
 *  applied by the site, so the count and the pages match what is shown. */
import { api, type HfModelQuery } from "../../lib/tauri-api";
import { PARAM_LAST, PARAM_STOPS } from "./constants";

export interface HfModel {
  id: string;
  downloads: number;
  likes: number;
  tags?: string[];
  pipeline_tag?: string;
  library_name?: string;
  lastModified?: string;
  createdAt?: string;
  /** `"auto"` or `"manual"` when the publisher's terms must be accepted. */
  gated?: boolean | string;
  numParameters?: number;
  contextLength?: number;
  /** Services that run the model right now. */
  providers?: string[];
}

export interface HfFilters {
  search: string;
  author: string;
  task: string | null;
  libraries: string[];
  apps: string[];
  providers: string[];
  languages: string[];
  licenses: string[];
  other: string[];
  relation: string | null;
  gated: boolean | null;
  /** Positions in `PARAM_STOPS`. */
  paramMin: number;
  paramMax: number;
  inference: boolean;
  /** A `SORT_OPTIONS` value. */
  sort: string;
}

export const NO_FILTERS: HfFilters = {
  search: "",
  author: "",
  task: null,
  libraries: [],
  apps: [],
  providers: [],
  languages: [],
  licenses: [],
  other: [],
  relation: null,
  gated: null,
  paramMin: 0,
  paramMax: PARAM_LAST,
  inference: false,
  sort: "",
};

export const PAGE_SIZE = 50;

export function toQuery(f: HfFilters): HfModelQuery {
  const [sort, order] = f.sort.split(":");
  return {
    search: f.search.trim(),
    author: f.author.trim(),
    sort,
    ascending: order === "asc",
    task: f.task,
    filter: [...f.libraries, ...f.languages, ...f.licenses, ...f.other],
    apps: f.apps,
    providers: f.providers,
    relation: f.relation,
    gated: f.gated,
    min_params: f.paramMin > 0 ? PARAM_STOPS[f.paramMin] : null,
    max_params: f.paramMax < PARAM_LAST ? PARAM_STOPS[f.paramMax] : null,
    inference: f.inference,
    limit: PAGE_SIZE,
  };
}

export async function loadPage(
  f: HfFilters,
  cursor: string | null,
  signal: AbortSignal,
): Promise<{ models: HfModel[]; next: string | null }> {
  const r = await api.hfListModels({ ...toQuery(f), cursor }, signal);
  return {
    models: Array.isArray(r.models) ? (r.models as HfModel[]) : [],
    next: r.next ?? null,
  };
}

/** Size in parameters: as reported, else read from the name (`-7B`). */
export function extractParams(model: HfModel): number | null {
  if (typeof model.numParameters === "number" && model.numParameters > 0) {
    return model.numParameters;
  }
  const m = model.id.match(/[-_./ ](\d+(?:\.\d+)?)\s?([bm])\b/i);
  if (!m) return null;
  return Math.round(
    parseFloat(m[1]) * (m[2].toLowerCase() === "b" ? 1e9 : 1e6),
  );
}

const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/i;

/** The name Ollama pulls a GGUF file from Hugging Face under, or null when it
 *  can't: files split in parts, and helper files that are no model. */
export function ollamaNameFor(
  repo: string,
  path: string,
  quant: string | null,
): string | null {
  const file = path.split("/").pop() ?? path;
  if (!quant || SHARD.test(file) || /mmproj|imatrix/i.test(file)) return null;
  return `hf.co/${repo}:${quant}`;
}

/** Name a downloaded repo file has on this Mac (`gguf::local_name`). */
export function localGgufName(path: string): string {
  return path.replace(/\//g, "__");
}
