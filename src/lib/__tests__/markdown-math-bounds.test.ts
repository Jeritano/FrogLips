// A formula stays within its own space: no length below the size limit, no
// pile of backward moves, no runaway row stretch. Normal math still renders.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import katex from "katex";
import { renderMarkdown } from "../markdown";

async function ensureKatexLoaded(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (renderMarkdown("$1$").includes('class="katex"')) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("KaTeX lazy load did not resolve in test");
}

const typeset = (out: string) => out.includes('class="katex"');

describe("math lengths", () => {
  it.each([
    ["a lowered box", "$\\raisebox{-1000em}{x}$"],
    ["a backward kern", "$\\kern-40em\\text{fake text}$"],
    ["a backward space", "$a\\hspace{-1000em}b$"],
    ["a backward math kern", "$a\\mkern-18000mu b$"],
    ["a backward skip with spaces", "$a\\kern -1000 em b$"],
    ["a lowered rule", "$\\rule[-1000em]{1em}{1em}$"],
    ["an absolute unit", "$a\\kern-1000in b$"],
    ["a length from a macro", "$\\def\\x{-1000em}\\kern\\x y$"],
    ["a negative row gap", "$$a\\\\[-1000em]b$$"],
    ["a negative gap in an environment", "$$\\begin{aligned}a\\\\[-30em]b\\end{aligned}$$"],
    ["a negative fraction bar", "$\\genfrac{}{}{-30em}{}{a}{b}$"],
    ["many small backward kerns", "$" + "\\kern-5em ".repeat(10) + "z$"],
    ["a huge row stretch", "$\\def\\arraystretch{1000}\\begin{array}{c}a\\\\b\\end{array}$"],
  ])("a formula with %s is not typeset", async (_name, md) => {
    await ensureKatexLoaded();
    const out = renderMarkdown(md);
    expect(typeset(out)).toBe(false);
    expect(out).toContain("katex-pending");
    expect(out).not.toMatch(/(?:height|margin-right|bottom|top|vertical-align):-?\d{3,}/);
  });

  it.each([
    ["small kerns and quads", "$a\\!b\\,c\\quad d\\qquad e$"],
    ["the TeX logos", "$\\TeX\\ \\LaTeX\\ \\KaTeX$"],
    ["a slight raise and kern", "$\\raisebox{0.5ex}{x}\\kern-0.5em y$"],
    ["spaced rows", "$$\\begin{aligned}a&=b\\\\[2ex]c&=d\\end{aligned}$$"],
    ["a stretched array", "$\\def\\arraystretch{1.5}\\begin{array}{c}p\\\\q\\end{array}$"],
    ["colon-equals and brackets", "$x \\coloneqq \\llbracket y \\rrbracket$"],
  ])("normal math with %s still renders", async (_name, md) => {
    await ensureKatexLoaded();
    expect(typeset(renderMarkdown(md))).toBe(true);
  });

  it("positive sizes are still capped rather than refused", async () => {
    await ensureKatexLoaded();
    const out = renderMarkdown("$\\rule{1000em}{1000em}$");
    expect(typeset(out)).toBe(true);
    expect(out).toContain("border-right-width:20em");
    expect(out).not.toMatch(/style="[^"]*1000em/);
  });

  it("malformed TeX still shows KaTeX's error text", async () => {
    await ensureKatexLoaded();
    const out = renderMarkdown("$\\frac{a$");
    expect(out).toContain("katex-error");
  });

  it("math is not typeset when the length check cannot run", async () => {
    await ensureKatexLoaded();
    const k = katex as unknown as { __parse?: unknown };
    const saved = k.__parse;
    k.__parse = undefined;
    try {
      expect(typeset(renderMarkdown("$q_{check}$"))).toBe(false);
    } finally {
      k.__parse = saved;
    }
  });
});

describe("message containment", () => {
  it("message bodies clip what they paint above or below them", () => {
    const css = readFileSync(
      join(__dirname, "..", "..", "styles", "markdown-extras.css"),
      "utf8",
    );
    const rule = /\.content\.markdown,\s*\.rt-bubble-body\.markdown\s*\{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toMatch(/overflow-y:\s*clip/);
  });
});
