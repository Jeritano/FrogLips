import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../markdown";
import { newStreamScan, splitStreaming } from "../streaming-split";

const fill = (n: number, word = "text") => `${word} `.repeat(n).trimEnd();
const long = fill(1_000); // 4,999 characters: enough to end a part

/** Feed `text` in pieces, as a stream would, and return the last split. */
function stream(text: string, step = 7) {
  const scan = newStreamScan();
  for (let n = step; n < text.length; n += step) {
    const r = splitStreaming(text.slice(0, n), scan);
    expect(r.parts.join("") + r.live + r.tail).toBe(text.slice(0, n));
  }
  return splitStreaming(text, scan);
}

describe("splitStreaming", () => {
  it("splits a short reply into finished blocks and the one being written", () => {
    expect(stream("one\n\ntwo\n\nthr")).toEqual({
      parts: [],
      live: "one\n\ntwo\n\n",
      tail: "thr",
    });
    expect(splitStreaming("a\n\n```js\nx\n\ny").tail).toBe("```js\nx\n\ny");
    expect(splitStreaming("a\n\n```js\nx\n```\n\n").tail).toBe("");
  });

  it("gives the same page in parts as in one piece", () => {
    const text = [
      `# Title\n\n${long}`,
      `Second **part**, ${long}`,
      `- a\n- b ${long}\n\n- still the same list\n\n  inside it`,
      `| a | b |\n|---|---|\n| 1 | 2 |`,
      `1. one ${long}\n\n2. two\n\n   more`,
      `\`\`\`ts\nconst a = 1;\n\nconst b = 2; // ${long}\n\`\`\``,
      `> quote ${long}\n\nEnd`,
      "last",
    ].join("\n\n");
    const { parts, live, tail } = stream(text, 97);
    expect(parts.length).toBeGreaterThan(3);
    expect(tail).toBe("last");
    const page = (html: string) => html.replace(/\n+</g, "<").trim();
    expect(page([...parts, live].map(renderMarkdown).join(""))).toBe(
      page(renderMarkdown(text.slice(0, -4))),
    );
  });

  it("keeps finished parts as they are", () => {
    const scan = newStreamScan();
    const text = `${long}\n\nnext\n`;
    const first = splitStreaming(text, scan).parts;
    expect(first).toEqual([`${long}\n\n`]);
    expect(splitStreaming(`${text}\nmore\n\nand more`, scan).parts).toBe(first);
  });

  it.each([
    ["a list item", `${long}\n\n- item\n`],
    ["a numbered item", `${long}\n\n2. item\n`],
    ["the inside of a list", `${long}\n\n  inside\n`],
    ["open raw HTML", `<details>\n\n${long}\n\nnext\n`],
    ["open math", `$$\nx ${long}\n\nnext\n`],
    ["open bracket math", `\\[\nx ${long}\n\nnext\n`],
    ["an open fence", `\`\`\`\n${long}\n\nnext\n`],
  ])("does not end a part before or inside %s", (_, text) => {
    expect(stream(text, 50).parts).toEqual([]);
  });

  it.each([
    ["closed math", `$$\nx\n$$\n\n${long}\n\nnext\n`],
    ["dollars in code", `Use \`$$\` here ${long}\n\nnext\n`],
    ["a link at the line start", `<https://a.example>\n\n${long}\n\nnext\n`],
    ["several blank lines", `${long}\n\n\n\nnext\n`],
  ])("ends a part after %s", (_, text) => {
    const { parts, live, tail } = stream(text, 50);
    expect(parts).toHaveLength(1);
    expect(live + tail).toBe("next\n");
  });

  it("starts over when the text is another one", () => {
    const scan = newStreamScan();
    splitStreaming(`${long}\n\nnext\n`, scan);
    const other = `${fill(1_000, "else")}\n\nnext\n\nx`;
    expect(splitStreaming(other, scan)).toEqual(splitStreaming(other));
    expect(splitStreaming("short", scan).tail).toBe("short");
  });
});
