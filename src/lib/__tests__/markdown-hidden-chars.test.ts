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
    const marks = [...code.querySelectorAll(".code-hidden-char")].map((m) =>
      m.getAttribute("data-hidden"),
    );
    expect(marks).toEqual(["⟦RLO⟧", "⟦LRI⟧", "⟦PDI⟧", "⟦LRI⟧", "⟦PDI⟧", "⟦PDF⟧"]);
    // Marks hold no text, so a selection or Copy takes only the code.
    for (const m of code.querySelectorAll(".code-hidden-char")) expect(m.textContent).toBe("");
    expect(root.querySelector(".code-hidden-badge")!.textContent).toBe("6 hidden characters");
  });

  it("marks them in inline code too", () => {
    const root = dom(renderMarkdown(`Run \`rm${ZWSP} -i x\` now`));
    const code = root.querySelector("code")!;
    expect(code.textContent).toBe("rm -i x");
    expect(code.querySelector(".code-hidden-char")!.getAttribute("data-hidden")).toBe("⟦ZWSP⟧");
  });

  it("marks them in code a user message holds", () => {
    const root = dom(renderUserContent(`try \`a${RLO}b\``));
    const code = root.querySelector("code")!;
    expect(code.textContent).toBe("ab");
    expect(code.querySelector(".code-hidden-char")).not.toBeNull();
  });

  it("leaves ordinary code, emoji and script joiners as they are", () => {
    const family = ch(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const persian = ch(0x0645, 0x06cc, 0x200c, 0x062e, 0x0648, 0x0627, 0x0645);
    const src = `const a = "${family}";\nconst b = "${persian}";`;
    const root = dom(renderMarkdown("```js\n" + src + "\n```\n"));
    expect(root.querySelector("pre code")!.textContent).toBe(src + "\n");
    expect(root.querySelector(".code-hidden-char")).toBeNull();
    expect(root.querySelector(".code-hidden-badge")).toBeNull();
  });
});
