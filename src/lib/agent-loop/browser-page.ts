import { api } from "../tauri-api";

/** Tools that act on the page open in the browser tool. What they send goes to
 *  that page's site, which their arguments do not name. */
export const ACTS_ON_PAGE: ReadonlySet<string> = new Set(["browser_click", "browser_fill"]);

/** The page a click or typed text is for: the one the approval showed, or the
 *  one open now. Empty when none is, which the native side refuses. */
export async function pageFor(options: { page?: string }): Promise<string> {
  return options.page ?? (await api.agentBrowserPage()) ?? "";
}

/** Longest address shown in an approval. A page chooses what follows its site
 *  name, so that part must not push the rest of the request out of sight. */
const SHOWN_MAX = 300;

/** `page` as an approval shows it. */
export function shownPage(page: string): string {
  return page.length > SHOWN_MAX
    ? `${page.slice(0, SHOWN_MAX)}… (${page.length - SHOWN_MAX} more characters)`
    : page;
}
