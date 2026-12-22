import { describe, expect, it } from "vitest";
import { renderMarkdown, renderUserContent } from "../markdown";
import { stripHiddenChars } from "../hidden-text";

const ch = (...cps: number[]) => String.fromCodePoint(...cps);
// Direction controls: right-to-left override, left-to-right isolate, pop
// isolate, pop formatting.
const [RLO, LRI, PDI, PDF] = [ch(0x202e), ch(0x2066), ch(0x2069), ch(0x202c)];
const ZWSP = ch(0x200b);

function dom(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

describe("hidden characters in chat code", () => {
  const line = `echo "ok${RLO}${LRI}"${PDI}${LRI} && echo second step #${PDI}${PDF}`;

  it("shows each one as a mark and keeps it out of the code's text", () => {
    const root = dom(renderMarkdown("```sh\n" + line + "\n```\n"));
    const code = root.querySelector("pre code")!;
    expect(code.textContent).toBe(stripHiddenChars(line) + "\n");
    expect(code.textContent).toBe('echo "ok" && echo second step #\n');
    const marks = [...code.querySelectorAll(".hidden-char-mark")].map((m) =>
      m.getAttribute("data-hidden"),
    );
    expect(marks).toEqual(["⟦RLO⟧", "⟦LRI⟧", "⟦PDI⟧", "⟦LRI⟧", "⟦PDI⟧", "⟦PDF⟧"]);
    // Marks hold no text, so a selection or Copy takes only the code.
    for (const m of code.querySelectorAll(".hidden-char-mark")) expect(m.textContent).toBe("");
    expect(root.querySelector(".code-hidden-badge")!.textContent).toBe("6 hidden characters");
  });

  it("marks them in inline code too", () => {
    const root = dom(renderMarkdown(`Run \`rm${ZWSP} -i x\` now`));
    const code = root.querySelector("code")!;
    expect(code.textContent).toBe("rm -i x");
    expect(code.querySelector(".hidden-char-mark")!.getAttribute("data-hidden")).toBe("⟦ZWSP⟧");
  });

  it("marks them in code a user message holds", () => {
    const root = dom(renderUserContent(`try \`a${RLO}b\``));
    const code = root.querySelector("code")!;
    expect(code.textContent).toBe("ab");
    expect(code.querySelector(".hidden-char-mark")).not.toBeNull();
  });

  it("leaves ordinary code, emoji and script joiners as they are", () => {
    const family = ch(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const persian = ch(0x0645, 0x06cc, 0x200c, 0x062e, 0x0648, 0x0627, 0x0645);
    const src = `const a = "${family}";\nconst b = "${persian}";`;
    const root = dom(renderMarkdown("```js\n" + src + "\n```\n"));
    expect(root.querySelector("pre code")!.textContent).toBe(src + "\n");
    expect(root.querySelector(".hidden-char-mark")).toBeNull();
    expect(root.querySelector(".code-hidden-badge")).toBeNull();
  });
});

describe("characters that reorder chat text outside code", () => {
  // Drawn as written, this line would show its last part first.
  const line = `Safe: ${RLO}evil-part${PDF} done`;

  it("are shown as marks in a paragraph, so the text reads as stored", () => {
    const root = dom(renderMarkdown(line));
    const p = root.querySelector("p")!;
    expect(p.textContent).toBe("Safe: evil-part done");
    expect(p.textContent).toBe(stripHiddenChars(line));
    const marks = [...p.querySelectorAll(".hidden-char-mark")];
    expect(marks.map((m) => m.getAttribute("data-hidden"))).toEqual(["⟦RLO⟧", "⟦PDF⟧"]);
    for (const m of marks) expect(m.textContent).toBe("");
  });

  it("are shown as marks in a table cell, a list item, a heading and a link", () => {
    const md = [
      `# Head${LRI}ing${PDI}`,
      "",
      `- item ${RLO}one${PDF}`,
      "",
      `| a | b |`,
      `|---|---|`,
      `| x${RLO}y | [li${RLO}nk](https://example.com) |`,
      "",
    ].join("\n");
    const root = dom(renderMarkdown(md));
    for (const sel of ["h1", "li", "td"]) {
      const el = root.querySelector(sel)!;
      expect(el.querySelector(".hidden-char-mark"), sel).not.toBeNull();
    }
    for (const node of [...root.querySelectorAll("*")].flatMap((e) => [...e.childNodes])) {
      if (node.nodeType === Node.TEXT_NODE) {
        expect(/[\u202A-\u202E\u2066-\u2069]/.test(node.nodeValue ?? "")).toBe(false);
      }
    }
  });

  it("are shown as marks in the prose of a user message that holds code", () => {
    const root = dom(renderUserContent(`run ${RLO}this${PDF} \`ls\``));
    expect(root.textContent).toBe("run this ls");
    expect(root.querySelectorAll(".hidden-char-mark").length).toBe(2);
  });

  it("are left out of a formula", () => {
    const root = dom(renderMarkdown(`Area $a${RLO}b$ here`));
    expect(/[\u202A-\u202E\u2066-\u2069]/.test(root.innerHTML)).toBe(false);
  });

  it("leave ordinary prose, right-to-left text and emoji as they are", () => {
    const family = ch(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const hebrew = ch(0x05e9, 0x05dc, 0x05d5, 0x05dd, 0x200f);
    const md = `Hello ${family} and ${hebrew} 42, with a${ZWSP}b.`;
    const root = dom(renderMarkdown(md));
    expect(root.querySelector(".hidden-char-mark")).toBeNull();
    expect(root.querySelector("p")!.textContent).toBe(md);
  });
});

describe("characters that reorder text in a typeset formula", () => {
  async function katexLoaded(): Promise<void> {
    for (let i = 0; i < 50; i++) {
      if (renderMarkdown("$1$").includes('class="katex"')) return;
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error("KaTeX did not load in the test");
  }
  const DIRECTION = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

  it.each([
    ["a character code in hex", '$\\text{\\char"202E abc}$'],
    ["a character code in decimal", "$\\char8238 x$"],
    ["a character code in octal", "$\\char'20056 x$"],
    ["an isolate from a macro", '$\\def\\r{\\char"2067}\\text{\\r xyz\\char"2069}$'],
    ["a direction mark", '$\\text{ab\\char"200F cd}$'],
    ["a literal control in the source", `$\\text{a${RLO}b}$`],
  ])("draws none when built from %s", async (_name, md) => {
    await katexLoaded();
    const out = renderMarkdown(`Run ${md} now`);
    expect(out).toContain('class="katex"');
    expect(DIRECTION.test(out)).toBe(false);
  });

  it("still typesets an ordinary formula and right-to-left letters", async () => {
    await katexLoaded();
    const root = dom(renderMarkdown('Area $\\pi r^2$ and $\\text{\\char"5D0}$'));
    expect(root.querySelectorAll(".katex").length).toBe(2);
    expect(root.querySelector(".katex-html")!.textContent).toContain("π");
    expect(root.innerHTML).toContain(ch(0x5d0));
  });
});
