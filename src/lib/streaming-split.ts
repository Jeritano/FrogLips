/**
 * Splits a reply that is still coming in, so that each new piece of text costs
 * the same however long the reply already is:
 *
 *  - `parts`: finished stretches of markdown. They never change again.
 *  - `live`: the finished blocks after them; grows by a block at a time.
 *  - `tail`: the block being written, shown as plain text.
 *
 * The scan state is kept between calls and only reads the lines that are new.
 */

/** A part ends at the first good place after this many characters. */
const PART_MIN_CHARS = 4_000;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
/** Starts a block of its own: not a list item or the inside of one, which may
 *  belong to the list above the blank line. */
const TOP_LEVEL_RE = /^(?![-+*]([ \t]|$)|\d+[.)]([ \t]|$))\S/;
/** A line of raw HTML: the element may stay open over the next blocks. */
const RAW_HTML_RE = /^ {0,3}<(?!https?:)[a-z!/?]/i;

export interface StreamScan {
  /** Characters read so far: the start of the first unfinished line. */
  scannedLen: number;
  fenceOpen: boolean;
  fenceChar: string;
  fenceLen: number;
  /** Start of the open fence's first line. */
  fenceStart: number;
  /** Just past the last blank line outside a fence. */
  blockEnd: number;
  prevBlank: boolean;
  rawHtml: boolean;
  /** Inside `$$ … $$` or `\[ … \]`. */
  mathOpen: boolean;
  parts: string[];
  /** Where the text after `parts` starts. */
  partStart: number;
}

export function newStreamScan(): StreamScan {
  return {
    scannedLen: 0,
    fenceOpen: false,
    fenceChar: "",
    fenceLen: 0,
    fenceStart: 0,
    blockEnd: 0,
    prevBlank: false,
    rawHtml: false,
    mathOpen: false,
    parts: [],
    partStart: 0,
  };
}

/** Read one line, which starts at `pos`, into the state. */
function readLine(s: StreamScan, line: string, pos: number): void {
  const fence = FENCE_RE.exec(line);
  if (fence) {
    const run = fence[1];
    if (!s.fenceOpen) {
      s.fenceOpen = true;
      s.fenceChar = run[0];
      s.fenceLen = run.length;
      s.fenceStart = pos;
    } else if (run[0] === s.fenceChar && run.length >= s.fenceLen) {
      s.fenceOpen = false;
    }
  } else if (!s.fenceOpen) {
    if (RAW_HTML_RE.test(line)) s.rawHtml = true;
    if (line.includes("$$") || line.includes("\\[") || line.includes("\\]")) {
      const text = line.replace(/`[^`]*`/g, "");
      for (const [mark] of text.matchAll(/\$\$|\\\[|\\\]/g)) {
        s.mathOpen = mark === "$$" ? !s.mathOpen : mark === "\\[";
      }
    }
  }
  const blank = line.trim() === "";
  if (blank && !s.fenceOpen && !s.prevBlank) {
    s.blockEnd = pos + line.length + 1;
  }
  s.prevBlank = blank;
}

/** Whether the text is still the one that was scanned, only longer. */
function continues(s: StreamScan, text: string): boolean {
  if (s.scannedLen > text.length) return false;
  if (s.scannedLen > 0 && text[s.scannedLen - 1] !== "\n") return false;
  const last = s.parts[s.parts.length - 1];
  return !last || text.startsWith(last, s.partStart - last.length);
}

/** `s` carries the scan from one call to the next for the same reply. */
export function splitStreaming(
  text: string,
  s: StreamScan = newStreamScan(),
): { parts: readonly string[]; live: string; tail: string } {
  if (!continues(s, text)) Object.assign(s, newStreamScan());

  let pos = s.scannedLen;
  for (
    let end = text.indexOf("\n", pos);
    end !== -1;
    end = text.indexOf("\n", pos)
  ) {
    const line = text.slice(pos, end);
    if (
      s.prevBlank &&
      !s.fenceOpen &&
      !s.rawHtml &&
      !s.mathOpen &&
      pos - s.partStart >= PART_MIN_CHARS &&
      TOP_LEVEL_RE.test(line)
    ) {
      s.parts = [...s.parts, text.slice(s.partStart, pos)];
      s.partStart = pos;
    }
    readLine(s, line, pos);
    pos = end + 1;
  }
  s.scannedLen = pos;

  // The unfinished line is read on a copy: it is not final yet.
  const now = { ...s };
  readLine(now, text.slice(pos), pos);
  // An unfinished fence stays in the tail as a whole.
  const cut = Math.max(
    s.partStart,
    now.fenceOpen ? Math.min(now.blockEnd, now.fenceStart) : now.blockEnd,
  );
  return {
    parts: s.parts,
    live: text.slice(s.partStart, cut),
    tail: text.slice(cut),
  };
}
