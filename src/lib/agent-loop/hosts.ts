/* Host names written out in text, either in a link or on their own. */

/** File names such as `main.rs` or `notes.md` look like hosts but are not. */
const FILE_LIKE_ENDINGS = new Set(
  "rs py sh md pl cc so zip mov ps mk ml mm tf vi pm am app la st do in js ts go java json txt csv log html css toml yaml yml lock cfg ini pdf doc docx png jpg svg".split(
    " ",
  ),
);

/** Lower case, no trailing dot, no leading `www.`. */
export function canonicalHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

const LINK = /https?:\/\/[^\s<>"'`)\]]+/gi;
const BARE =
  /(?<![\w@./~-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,24}))(?![\w-])(?!\.[a-z])/gi;

const DNS_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const IPV6_LITERAL = /^\[[0-9a-f:.]+\]$/;

/** True when `host` (canonical form) names one site exactly: DNS labels of
 *  letters, digits, hyphens and underscores, or a bracketed IPv6 address. A
 *  wildcard such as `*.example.com`, written out or percent-encoded, is not. */
export function isExactHost(host: string): boolean {
  if (IPV6_LITERAL.test(host)) return true;
  return host.length <= 253 && host.split(".").every((l) => DNS_LABEL.test(l));
}

/** Hosts of the links in `text` (exact or not) and the text without them. */
function linkHosts(text: string): { exact: Set<string>; inexact: Set<string>; rest: string } {
  const exact = new Set<string>();
  const inexact = new Set<string>();
  const rest = text.replace(LINK, (raw) => {
    try {
      const h = canonicalHost(new URL(raw).hostname);
      if (h) (isExactHost(h) ? exact : inexact).add(h);
    } catch {
      /* not a usable address */
    }
    return " ";
  });
  return { exact, inexact, rest };
}

/** Every host written out in `text`, canonical form, without repeats. A link
 *  whose host is not one exact site (see {@link isExactHost}) names none. */
export function hostsIn(text: string): string[] {
  const { exact: out, rest } = linkHosts(text);
  for (const m of rest.matchAll(BARE)) {
    if (!FILE_LIKE_ENDINGS.has(m[2].toLowerCase())) {
      out.add(canonicalHost(m[1]));
    }
  }
  return [...out];
}

/** Hosts of links in `text` that name no exact site, such as a wildcard. */
export function inexactHostsIn(text: string): string[] {
  return [...linkHosts(text).inexact];
}
