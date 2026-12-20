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
