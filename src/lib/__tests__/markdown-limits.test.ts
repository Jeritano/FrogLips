import { describe, expect, it, vi } from "vitest";
import katex from "katex";
import { renderMarkdown } from "../markdown";

async function ensureKatexLoaded(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (renderMarkdown("$1$").includes('class="katex"')) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("KaTeX lazy load did not resolve in test");
}

describe("renderMarkdown limits", () => {
  it("deep blockquote nesting renders as escaped plain text instead of throwing", () => {
    const out = renderMarkdown(">".repeat(5000) + " <b>hi</b>");
    expect(out).toContain('class="md-plain-fallback"');
    expect(out).toContain("&lt;b&gt;hi&lt;/b&gt;");
  });

  it("long runs of emphasis markers fall back quickly", () => {
    const t0 = Date.now();
    const out = renderMarkdown("*a ".repeat(8000));
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("strikethrough runs count toward the inline limit", () => {
    const t0 = Date.now();
    const out = renderMarkdown("~a ".repeat(30000));
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it.each([
    ["dash list markers", "- ".repeat(3000) + "x"],
    ["numbered list markers", "1. ".repeat(3000) + "x"],
    ["mixed quote and list markers", "> - ".repeat(1500) + "x"],
  ])("deep nesting on one line (%s) falls back quickly", (_name, md) => {
    const t0 = Date.now();
    const out = renderMarkdown(md);
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it.each([
    ["exclamation marks", "!".repeat(150000)],
    ["backslashes", "\\".repeat(150000)],
    ["angle autolinks", "<a@b.c> ".repeat(15000)],
  ])("long runs of other inline openers (%s) fall back quickly", (_name, md) => {
    const t0 = Date.now();
    const out = renderMarkdown(md);
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it.each([
    ["display math around a list-item fence", "$$\n- ```\n  $$\n  " + "~a ".repeat(30000)],
    ["inline math around a list-item fence", "\\(\n- ```\n  \\)\n  " + "~a ".repeat(30000)],
    ["bare carriage return after an indented line", "    x\r" + "~a ".repeat(30000)],
    ["carriage return and line feed after an indented line", "    x\r\n" + "~a ".repeat(30000)],
  ])("the check sees the text the parser sees (%s)", (_name, md) => {
    const t0 = Date.now();
    const out = renderMarkdown(md);
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it.each([
    ["many inline math spans", "$a$ ".repeat(45000)],
    ["unclosed display openers", "\\[ ".repeat(60000)],
    ["unclosed inline openers", "\\( ".repeat(60000)],
    ["code spans mixed with math", "`a` $a$ ".repeat(24000)],
  ])("math extraction stays fast on large input (%s)", (_name, md) => {
    const t0 = Date.now();
    const out = renderMarkdown(md);
    expect(out).toContain("md-plain-fallback");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("carriage-return line endings still render as markdown", async () => {
    await ensureKatexLoaded();
    const out = renderMarkdown("# Title\r\n\r\n- one\r- two\r\n\r\n$x^2$ and `$y$`\r\n");
    expect(out).not.toContain("md-plain-fallback");
    expect(out).toContain("<h1");
    expect(out).toContain("<li>two</li>");
    expect(out).toContain('class="katex"');
    expect(out).toContain("<code>$y$</code>");
  });

  it("a long code reply with many underscores and stars still renders as markdown", () => {
    const body = Array.from(
      { length: 1100 },
      (_, i) => `def some_func_${i}(arg_one, arg_two):\n    return arg_one * arg_two ** 2`,
    ).join("\n");
    const out = renderMarkdown("Here is the module:\n\n```python\n" + body + "\n```\n");
    expect(out).not.toContain("md-plain-fallback");
    expect(out).toContain("<pre");
    expect(out).toContain("some_func_1099");
  });

  it("snake_case identifiers in prose do not count as emphasis", () => {
    const out = renderMarkdown("Use the_var_name ".repeat(3000) + "and **bold**");
    expect(out).not.toContain("md-plain-fallback");
    expect(out).toContain("<strong>bold</strong>");
  });

  it("a parser failure falls back to plain text", async () => {
    await ensureKatexLoaded();
    const spy = vi.spyOn(katex, "renderToString").mockImplementation(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    const out = renderMarkdown("before $x^{2}$ after");
    expect(out).toContain("before");
    expect(out).not.toContain('class="katex"');
    spy.mockRestore();
  });

  it("deeply nested braces in math stay raw TeX", async () => {
    await ensureKatexLoaded();
    const out = renderMarkdown("$" + "{".repeat(3000) + "x" + "}".repeat(3000) + "$");
    expect(out).not.toContain('class="katex"');
  });

  it("normal markdown and math still render", async () => {
    await ensureKatexLoaded();
    const out = renderMarkdown("> quote\n\n**bold** and $x^2$\n\n- a\n  - b");
    expect(out).toContain("<blockquote>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain('class="katex"');
  });
});
