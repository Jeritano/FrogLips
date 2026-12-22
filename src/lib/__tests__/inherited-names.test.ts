import { describe, expect, it } from "vitest";
import { renderMarkdown, safeFenceLanguage } from "../markdown";
import { resolveCloudPullId } from "../cloud-tags";
import { safeCalculate } from "../agent-loop/dispatch";

/**
 * Names that come from outside (a model's code-fence language or expression, a
 * library listing) look only at a table's own entries: inherited members such
 * as `constructor`, `__proto__` or `toString` are never taken for one.
 */
const INHERITED = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];

describe("lookups by an outside name", () => {
  it("renders a code fence named like an inherited member as an ordinary code block", () => {
    for (const lang of INHERITED) {
      const html = renderMarkdown(`\`\`\`${lang}\nx = 1\n\`\`\`\n\n**bold**`);
      expect(html, lang).not.toContain("md-plain-fallback");
      expect(html, lang).toContain("code-copy-btn");
      expect(html, lang).toContain('data-filename="snippet.txt"');
      expect(html, lang).toContain("<strong>bold</strong>");
    }
  });

  it("decodes only real character references in a fence's language", () => {
    // A reference named like an inherited member is left as written.
    expect(renderMarkdown("```&constructor;\nx = 1\n```")).not.toContain("language-function");
    expect(safeFenceLanguage("&constructor;")).toBe("");
    expect(safeFenceLanguage("py&nbsp;title")).toBe("py");
  });

  it("still maps a known fence language", () => {
    const html = renderMarkdown("```py\nx = 1\n```");
    expect(html).toContain('data-filename="snippet.py"');
  });

  it("refuses an inherited name in a calculation as unknown", () => {
    for (const name of ["constructor", "__proto__", "constructor(2)", "2 + __proto__"]) {
      const r = safeCalculate(name);
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.error, name).toMatch(/unknown name/);
    }
    const pi = safeCalculate("2 * pi");
    expect(pi.ok && pi.result).toBeCloseTo(2 * Math.PI);
    const root = safeCalculate("sqrt(16)");
    expect(root.ok && root.result).toBe(4);
  });

  it("builds a cloud pull id from the name, not from an inherited member", () => {
    for (const name of INHERITED) {
      expect(resolveCloudPullId(name)).toBe(`${name}:cloud`);
    }
  });
});
