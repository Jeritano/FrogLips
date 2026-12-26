import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Which rule wins when several sheets style the same element. The sheets are
 * read in the order App.css imports them and resolved by specificity, then
 * position. `:hover` is stood in for by a `data-hover` attribute.
 */

const read = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const APP_SHEETS = [...read("src/App.css").matchAll(/@import "\.\/(styles\/[\w-]+\.css)";/g)].map(
  (m) => `src/${m[1]}`,
);

interface Rule {
  selector: string;
  body: string;
}

/** Top-level style rules; `@media`, `@keyframes` and other at-blocks are left out. */
function rules(files: string[]): Rule[] {
  const out: Rule[] = [];
  for (const file of files) {
    const css = read(file).replace(/@import[^\n]*\n/g, "");
    let depth = 0;
    let start = 0;
    let head = "";
    for (let i = 0; i < css.length; i++) {
      if (css[i] === "{") {
        if (depth++ === 0) {
          head = css.slice(start, i).trim();
          start = i + 1;
        }
      } else if (css[i] === "}" && --depth === 0) {
        if (!head.startsWith("@")) {
          for (const selector of head.split(/,(?![^(]*\))/)) {
            out.push({ selector: selector.trim(), body: css.slice(start, i) });
          }
        }
        start = i + 1;
      }
    }
  }
  return out;
}

function specificity(selector: string): number {
  const s = selector.replace(/:not\(([^)]*)\)/g, " $1 ");
  const ids = s.match(/#[\w-]+/g)?.length ?? 0;
  const classes = s.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g)?.length ?? 0;
  const elements = s.match(/(^|[\s>+~])[a-z][\w-]*/g)?.length ?? 0;
  return ids * 10000 + classes * 100 + elements;
}

function winner(el: Element, property: string, files = APP_SHEETS): string | undefined {
  let best: { weight: number; value: string } | undefined;
  for (const rule of rules(files)) {
    const decl = [...rule.body.matchAll(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, "g"))].pop();
    if (!decl) continue;
    const selector = rule.selector.replace(/:hover/g, "[data-hover]");
    try {
      if (!el.matches(selector)) continue;
    } catch {
      continue; // pseudo-elements
    }
    const weight = specificity(selector);
    if (!best || weight >= best.weight) best = { weight, value: decl[1].trim() };
  }
  return best?.value;
}

function draw(html: string): Element {
  document.body.innerHTML = html;
  return document.querySelector("[data-t]")!;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("the rule meant for an element wins", () => {
  const cases: [string, string, string, string | RegExp][] = [
    ["privacy panel width", '<div data-t class="dashboard-modal privacy-modal"></div>', "max-width", "600px"],
    ["disabled Allow under the pointer", '<button data-t data-hover disabled class="agent-confirm-allow"></button>', "opacity", "0.45"],
    ["destructive acknowledgement", '<label data-t class="agent-confirm-remember agent-confirm-ack"></label>', "color", "var(--danger-fg)"],
    ["model list error", '<div data-t class="mb-empty mb-empty-err"></div>', "color", "var(--danger-fg)"],
    ["large spinner", '<span data-t class="mb-spinner mb-spinner-lg"></span>', "width", "16px"],
    ["crash log height", '<pre data-t class="diag-detail diag-crash-log"></pre>', "max-height", "280px"],
    ["About You save", '<button data-t class="agent-settings-btn profile-save"></button>', "background", "var(--accent)"],
    ["About You save, hovered", '<button data-t data-hover class="agent-settings-btn profile-save"></button>', "background", "var(--accent)"],
    ["checkbox row", '<label data-t class="wf-field wf-field-check"></label>', "flex-direction", "row"],
    ["checkbox width", '<label class="wf-field wf-field-check"><input data-t type="checkbox"></label>', "width", "auto"],
    ["hovered Pull", '<button data-t data-hover class="mb-pull-btn"></button>', "background", /var\(--accent\)/],
    ["hovered dashboard action", '<button data-t data-hover class="dashboard-action-btn"></button>', "background", /var\(--accent\)/],
    ["hovered pulled model", '<button data-t data-hover class="mb-pull-btn done"></button>', "background", "var(--green-bg)"],
    ["hovered Stop", '<button data-t data-hover class="send-btn stop"></button>', "background", /var\(--danger\)/],
  ];
  it.each(cases)("%s", (_name, html, property, want) => {
    const got = winner(draw(html), property);
    if (typeof want === "string") expect(got).toBe(want);
    else expect(got).toMatch(want);
  });
});

describe("window-wide layers and motion", () => {
  it("opens the command palette over every panel", () => {
    const z = winner(draw('<div data-t class="cmdk-overlay"></div>'), "z-index");
    expect(z).toBe("calc(var(--z-approval) - 10)");
  });

  it("stacks toasts instead of placing each in the same corner", () => {
    expect(winner(draw('<div data-t class="toast"></div>'), "position")).toBeUndefined();
    expect(winner(draw('<div data-t class="toast-stack"></div>'), "position")).toBe("fixed");
  });

  it("keeps spinners turning when motion is reduced", () => {
    const tokens = read("src/styles/tokens.css");
    const guard = tokens.slice(tokens.indexOf("@media (prefers-reduced-motion: reduce)"));
    for (const cls of [".ui-spinner", ".mb-spinner", ".backend-restart-spinner"]) {
      expect(guard).toContain(cls);
    }
    expect(guard).toMatch(/animation-iteration-count:\s*infinite !important/);
  });

  it("resets the page margin in the Quick Prompt window", () => {
    draw("<div data-t></div>");
    expect(winner(document.body, "margin", ["src/styles/quick.css"])).toBe("0");
  });
});

describe("status colours", () => {
  const rgb = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const luminance = (c: number[]) =>
    c
      .map((v) => v / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);

  it("reads green status text on its tint in both themes", () => {
    const css = read("src/styles/tokens.css");
    const light = css.indexOf(':root[data-theme="light"]');
    for (const block of [css.slice(0, light), css.slice(light)]) {
      const value = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)![1];
      const [r, g, b, alpha] = value("--green-bg").match(/[\d.]+/g)!.map(Number);
      const under = rgb(value("--surface-2").slice(1));
      const tint = [r, g, b].map((v, i) => v * alpha + under[i] * (1 - alpha));
      const [a, z] = [luminance(rgb(value("--green-fg").slice(1))), luminance(tint)].sort((x, y) => y - x);
      expect((a + 0.05) / (z + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
