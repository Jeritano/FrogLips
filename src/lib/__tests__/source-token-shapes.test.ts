// The repository is public and secret scanners (including the host's push
// protection) read every committed line. A test value written as one whole
// provider-format token looks like a leaked credential to them, so test
// values of those formats are written in two pieces and joined when the
// test runs (`concat!("ghp_", "…")` in Rust, `"ghp_" + "…"` here). This reads
// the source folders and fails on any whole token of those formats.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");

const ROOTS = [
  "src",
  "src-tauri/src",
  "src-tauri/capabilities",
  "src-tauri/permissions",
  "e2e",
  "scripts",
  "docs",
  ".github",
];

const SKIP_DIRS = new Set(["node_modules", "target", "dist", "gen", "test-results", ".git"]);

const TEXT = /\.(?:ts|tsx|js|mjs|cjs|rs|md|json|toml|ya?ml|html|css|sh|py|txt|example)$/;

/** Whole tokens in the formats secret scanners act on. */
const SHAPES: Array<[string, RegExp]> = [
  ["GitHub token", /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ["GitHub fine-grained token", /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/],
  ["GitLab token", /glpat-[0-9A-Za-z_-]{20}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Google OAuth client secret", /GOCSPX-[0-9A-Za-z_-]{28}/],
  ["Google service account key id", /"private_key_id":\s*"[0-9a-f]{40}"/],
  ["Slack token", /xox[abposr]-[0-9]{10,13}-[0-9]{10,13}/],
  ["Slack app token", /xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-z0-9]+/],
  ["Telegram bot token", /(?<![0-9])[0-9]{8,10}:AA[0-9A-Za-z_-]{33}(?![0-9A-Za-z_-])/],
  ["Anthropic key", /sk-ant-(?:api|admin)[0-9]{2}-[A-Za-z0-9_-]{93}AA/],
  ["OpenAI key", /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/],
  ["Stripe live key", /(?:sk|rk)_live_[0-9A-Za-z]{24,}/],
  ["npm token", /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ["Hugging Face token", /(?<![A-Za-z0-9_])hf_[A-Za-z]{34}(?![A-Za-z])/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\r?\n)[A-Za-z0-9+/]/],
];

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(p);
      } else if (entry.isFile() && TEXT.test(entry.name)) {
        out.push(p);
      }
    }
  };
  for (const r of ROOTS) walk(path.join(ROOT, r));
  for (const dir of [ROOT, path.join(ROOT, "src-tauri")]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && TEXT.test(entry.name) && !entry.name.endsWith("-lock.json")) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out;
}

describe("committed source", () => {
  it("finds the source it checks", () => {
    const files = sourceFiles().map((f) => path.relative(ROOT, f));
    expect(files).toContain(path.join("src-tauri", "src", "redact.rs"));
    expect(files).toContain(path.join("src", "lib", "__tests__", "secret-redact.test.ts"));
  });

  it("holds no whole provider-format token", () => {
    const found: string[] = [];
    for (const file of sourceFiles()) {
      const text = fs.readFileSync(file, "utf8");
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        for (const [name, shape] of SHAPES) {
          if (shape.test(line)) found.push(`${path.relative(ROOT, file)}:${i + 1}: ${name}`);
        }
      });
    }
    expect(found).toEqual([]);
  });

  it("recognises each format when it is whole", () => {
    // Built from pieces, as the fixtures elsewhere are.
    const whole = [
      "ghp_" + "0123456789abcdefghijABCDEFGHIJ012345",
      "glpat-" + "0123456789abcdefABCD",
      "AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
      "123456789:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ",
      "xoxb-" + "123456789012-1234567890123-AbCdEfGh",
      "xapp-" + "1-A0123456789-0123456789-abcdef",
      '"private_key_id": "' + "0123456789abcdef".repeat(2) + '01234567"',
      "-----BEGIN RSA PRIVATE" + " KEY-----\\nMIIE",
    ];
    for (const v of whole) {
      expect(SHAPES.some(([, shape]) => shape.test(v))).toBe(true);
    }
  });
});
