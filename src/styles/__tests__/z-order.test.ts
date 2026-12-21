import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Confirmations and questions (tool approvals, a Flow's yes/no, ask-user) are
 * drawn above every other layer the app paints, so a panel, wizard or banner
 * open at the time never covers them.
 */

const STYLE_DIR = "src/styles";

function stylesheets(): string[] {
  return [
    "src/App.css",
    ...readdirSync(STYLE_DIR)
      .filter((f) => f.endsWith(".css"))
      .map((f) => join(STYLE_DIR, f)),
  ];
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "__tests__") sources(p, out);
    } else if (/\.(tsx?|jsx?)$/.test(name) && !/\.test\./.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

function tokens(): Map<string, string> {
  const map = new Map<string, string>();
  for (const file of stylesheets()) {
    for (const m of stripComments(readFileSync(file, "utf8")).matchAll(/(--z-[\w-]+)\s*:\s*([^;]+);/g)) {
      map.set(m[1], m[2].trim());
    }
  }
  return map;
}

/** A z-index value as a number: plain, a `--z-*` token, or calc() of them. */
function resolve(value: string, vars: Map<string, string>, depth = 0): number | null {
  if (depth > 8) return null;
  let v = value.trim().replace(/\s*!important$/, "");
  let bad = false;
  v = v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (_m, name: string, fallback?: string) => {
    const own = vars.get(name) ?? fallback;
    const n = own == null ? null : resolve(own, vars, depth + 1);
    if (n == null) bad = true;
    return String(n);
  });
  if (bad) return null;
  return arithmetic(v.replace(/^calc\((.*)\)$/, "$1"));
}

/** Value of `a + b - c * d / e` with parentheses; null for anything else. */
function arithmetic(text: string): number | null {
  const parts = text.match(/\d+(?:\.\d+)?|[-+*/()]|\S/g) ?? [];
  let i = 0;
  const atom = (): number | null => {
    const t = parts[i++];
    if (t === "(") {
      const v = sum();
      return parts[i++] === ")" ? v : null;
    }
    if (t === "-") {
      const v = atom();
      return v == null ? null : -v;
    }
    return t != null && /^\d/.test(t) ? Number(t) : null;
  };
  const product = (): number | null => {
    let v = atom();
    while (v != null && (parts[i] === "*" || parts[i] === "/")) {
      const op = parts[i++];
      const r = atom();
      v = r == null ? null : op === "*" ? v * r : v / r;
    }
    return v;
  };
  const sum = (): number | null => {
    let v = product();
    while (v != null && (parts[i] === "+" || parts[i] === "-")) {
      const op = parts[i++];
      const r = product();
      v = r == null ? null : op === "+" ? v + r : v - r;
    }
    return v;
  };
  const v = sum();
  return i === parts.length && v != null && Number.isFinite(v) ? v : null;
}

interface Layer {
  where: string;
  selector: string;
  z: number;
}

function cssLayers(vars: Map<string, string>): Layer[] {
  const out: Layer[] = [];
  for (const file of stylesheets()) {
    const css = stripComments(readFileSync(file, "utf8"));
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const decl = /(?:^|;)\s*z-index\s*:\s*([^;]+)/.exec(m[2]);
      // A keyword (auto, inherit…) starts no layer of its own.
      if (!decl || /^(auto|inherit|initial|unset|revert)\b/.test(decl[1].trim())) continue;
      const z = resolve(decl[1], vars);
      expect(z, `${file}: ${m[1].trim()} z-index ${decl[1]}`).not.toBeNull();
      out.push({ where: file, selector: m[1].trim(), z: z! });
    }
  }
  return out;
}

function inlineLayers(): Layer[] {
  const out: Layer[] = [];
  for (const file of sources("src")) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/zIndex\s*:\s*["'`]?(-?\d+)|z-index\s*:\s*(-?\d+)/g)) {
      out.push({ where: file, selector: "inline style", z: Number(m[1] ?? m[2]) });
    }
  }
  return out;
}

describe("layer order", () => {
  it("draws confirmations above every other layer", () => {
    const vars = tokens();
    const layers = [...cssLayers(vars), ...inlineLayers()];
    const overlay = layers.filter((l) => l.selector === ".agent-confirm-overlay");
    expect(overlay).toHaveLength(1);
    const top = overlay[0].z;
    expect(top).toBe(resolve("var(--z-approval)", vars));
    const above = layers.filter((l) => l !== overlay[0] && l.z >= top);
    expect(above.map((l) => `${l.where}: ${l.selector} (${l.z})`)).toEqual([]);
  });

  it("finds the panels a run can be watched from", () => {
    // The check above only means something if it sees the high layers.
    const vars = tokens();
    const bySelector = new Map(cssLayers(vars).map((l) => [l.selector, l.z]));
    for (const sel of [
      ".skills-panel-overlay",
      ".skills-steps-overlay",
      ".cs-panel-overlay",
      ".cs-body-overlay",
      ".setup-wizard-overlay",
    ]) {
      expect(bySelector.get(sel), sel).toBeGreaterThan(200);
    }
    // Inline styles are read too (the app has some today).
    expect(inlineLayers().length).toBeGreaterThan(0);
  });
});
