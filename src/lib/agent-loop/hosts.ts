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

/** Every host written out in `text`, canonical form, without repeats. */
export function hostsIn(text: string): string[] {
  const out = new Set<string>();
  const rest = text.replace(LINK, (raw) => {
    try {
      const h = canonicalHost(new URL(raw).hostname);
      if (h) out.add(h);
    } catch {
      /* not a usable address */
    }
    return " ";
  });
  for (const m of rest.matchAll(BARE)) {
    if (!FILE_LIKE_ENDINGS.has(m[2].toLowerCase())) {
      out.add(canonicalHost(m[1]));
    }
  }
  return [...out];
}
