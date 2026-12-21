import { describe, expect, it } from "vitest";
import { renderMarkdown, renderUserContent, safeFenceLanguage } from "../markdown";

/** Every class token in rendered HTML, read back through the DOM. */
function classesIn(html: string): string[] {
  const box = document.createElement("div");
  box.innerHTML = html;
  return [...box.querySelectorAll("[class]")].flatMap((el) => [...el.classList]);
}

/** Classes the app itself puts around a code block, after sanitizing. */
const CHROME = new Set([
  "code-block",
  "code-block-header",
  "code-lang",
  "code-block-actions",
  "code-wrap-btn",
  "code-download-btn",
  "code-copy-btn",
]);

const fromReply = (html: string) =>
  classesIn(html).filter((c) => !CHROME.has(c) && c !== "hljs" && !c.startsWith("hljs-"));

describe("a fenced block's language", () => {
  it("cannot add classes, however the info string is spelled", () => {
    for (const info of [
      "x&#32;message-list",
      "x&#x20;rt-bubble&#9;open",
      "x&#X0A;sidebar",
      "x&nbsp;modal",
      "py&#32;foo&#32;bar",
      "x&quot; onclick=&quot;y",
      'x" title="y',
      "x&amp;#32;modal",
      "x\u00A0modal",
    ]) {
      const out = renderMarkdown("```" + info + "\nbody\n```\n");
      const classes = fromReply(out);
      expect(classes.length, info).toBeLessThanOrEqual(1);
      for (const c of classes) expect(c, info).toMatch(/^language-[A-Za-z0-9_+#.-]+$/);
      expect(out, info).not.toMatch(/modal|sidebar|rt-bubble|message-list|onclick/);
    }
  });

  it("keeps ordinary language names, and the first word of a longer info string", () => {
    expect(safeFenceLanguage("ts")).toBe("ts");
    expect(safeFenceLanguage("c++")).toBe("c++");
    expect(safeFenceLanguage("c#")).toBe("c#");
    expect(safeFenceLanguage("objective-c")).toBe("objective-c");
    expect(safeFenceLanguage('python title="a.py"')).toBe("python");
    expect(safeFenceLanguage("x&#32;modal")).toBe("x");
    expect(safeFenceLanguage("&lt;b&gt;")).toBe("");
    expect(safeFenceLanguage(undefined)).toBe("");
    const out = renderMarkdown("```ts\nconst x = 1;\n```\n");
    expect(out).toContain('<code class="hljs language-ts">');
    expect(out).toContain('<span class="code-lang">ts</span>');
    expect(renderMarkdown("```c++\nint x;\n```\n")).toContain("language-c++");
  });

  it("applies to code pasted into a user message too", () => {
    const out = renderUserContent("see:\n```x&#32;message-list\nbody\n```\n");
    expect(out).not.toContain("message-list");
  });
});

describe("classes in rendered replies", () => {
  it("highlight.js token classes are kept", () => {
    const out = renderMarkdown("```plaintext\nhello\n```\n\nUse `x` here.");
    expect(classesIn(out)).toContain("hljs");
    for (const c of classesIn(out)) {
      expect(CHROME.has(c) || /^(hljs(-[\w-]+)?|language-[\w#+.-]+|[A-Za-z][A-Za-z0-9]*_+)$/.test(c)).toBe(true);
    }
  });

  it("lists, tables and links carry no class of their own", () => {
    const out = renderMarkdown(
      "- [x] done\n- item\n\n| a | b |\n|:-|-:|\n| 1 | 2 |\n\n[link](https://example.com) **b** _i_",
    );
    expect(classesIn(out)).toEqual([]);
  });
});
