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

/** Whole tokens in the formats secret scanners act on, one line at a time. */
const SHAPES: Array<[string, RegExp]> = [
  ["GitHub token", /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ["GitHub fine-grained token", /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/],
  ["GitLab token", /glpat-[0-9A-Za-z_-]{20}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Google OAuth client secret", /GOCSPX-[0-9A-Za-z_-]{28}/],
  ["Google OAuth access token", /ya29\.[0-9A-Za-z_-]{20,}/],
  ["Google service account key id", /"private_key_id":\s*"[0-9a-f]{40}"/],
  [
    "Google service account key",
    /"private_key":\s*"-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\r?\n)[A-Za-z0-9+/]/,
  ],
  ["Slack token", /xox[abposre]-[0-9]{10,13}-[0-9A-Za-z-]{10,}/],
  ["Slack config token", /xoxe\.xox[bp]-[0-9]-[A-Za-z0-9]{20,}/],
  ["Slack app token", /xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-z0-9]+/],
  [
    "Slack webhook",
    /hooks\.slack\.com\/services\/T[A-Za-z0-9_]{8,}\/B[A-Za-z0-9_]{8,}\/[A-Za-z0-9_]{20,}/,
  ],
  ["Telegram bot token", /(?<![0-9])[0-9]{8,10}:AA[0-9A-Za-z_-]{30,}/],
  ["Anthropic key", /sk-ant-(?:api|admin)[0-9]{2}-[A-Za-z0-9_-]{20,}/],
  ["OpenAI key", /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/],
  ["OpenAI project key", /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/],
  ["OpenAI key marker", /[A-Za-z0-9_-]{10,}T3BlbkFJ[A-Za-z0-9_-]{10,}/],
  ["Stripe key", /(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{24,}/],
  ["Stripe webhook secret", /whsec_[0-9A-Za-z]{32,}/],
  ["Twilio id", /(?<![A-Za-z0-9])(?:AC|SK)[0-9a-fA-F]{32}(?![0-9A-Za-z])/],
  ["AWS access key id", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/],
  [
    "AWS secret access key",
    /(?:aws_?secret_?access_?key|SecretAccessKey)["'\s:=,(]{1,8}[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/i,
  ],
  ["Azure storage key", /AccountKey=[A-Za-z0-9+/]{40,}/],
  ["Azure SAS signature", /[?&]sig=[A-Za-z0-9%+/]{30,}/],
  ["Azure connection string", /DefaultEndpointsProtocol=[^;\s"']+;AccountName=/],
  ["npm token", /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ["PyPI token", /pypi-AgEI[A-Za-z0-9_-]{50,}/],
  ["Hugging Face token", /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{34,}(?![A-Za-z0-9])/],
  ["Shopify token", /shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}/],
  ["SendGrid key", /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/],
  ["Mailgun key", /(?<![A-Za-z0-9])key-[0-9a-zA-Z]{32}(?![0-9A-Za-z])/],
  ["Mailchimp key", /(?<![0-9a-f])[0-9a-f]{32}-us[0-9]{1,2}(?![0-9])/],
  [
    "Discord bot token",
    /(?<![A-Za-z0-9_-])[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}(?![A-Za-z0-9_-])/,
  ],
  ["Databricks token", /dapi[0-9a-f]{32}/],
  ["Doppler token", /dp\.(?:pt|st|sa|ct|scim|audit)\.[A-Za-z0-9]{20,}/],
  ["Postman key", /PMAK-[0-9A-Za-z]{20,}-[0-9A-Za-z]{20,}/],
  ["Square token", /sq0(?:atp|csp)-[0-9A-Za-z_-]{22,}/],
  ["Square access token", /(?<![A-Za-z0-9])EAAA[A-Za-z0-9_+=-]{60,}/],
  ["Dropbox token", /(?<![A-Za-z0-9.])sl\.(?:u\.)?[A-Za-z0-9_-]{100,}/],
  ["Atlassian token", /AT(?:ATT|CTT)[A-Za-z0-9_=+/-]{20,}/],
  ["Linear key", /lin_(?:api|oauth)_[A-Za-z0-9]{30,}/],
  ["Notion token", /(?:(?<![A-Za-z0-9_])secret_[A-Za-z0-9]{43}(?![A-Za-z0-9])|ntn_[A-Za-z0-9]{40,})/],
  ["Supabase token", /sbp_[A-Za-z0-9]{40,}/],
  ["Figma token", /figd_[A-Za-z0-9_-]{30,}/],
  ["Grafana token", /(?:glc_[A-Za-z0-9+/]{32,}|glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})/],
  ["New Relic key", /NR(?:AK|JS|II)-[A-Za-z0-9]{19,}/],
  ["DigitalOcean token", /do[opr]_v1_[a-f0-9]{64}/],
  ["Pulumi token", /pul-[a-f0-9]{40}/],
  ["Fly token", /(?:fo1_[A-Za-z0-9_-]{40,}|FlyV1 fm[12]_[A-Za-z0-9+/=_-]{20,})/],
  [
    "JSON web token",
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  ],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----(?:\\n|\r?\n)[A-Za-z0-9+/]/],
];

/** Shapes that span lines: a whole PEM private key block. */
const FILE_SHAPES: Array<[string, RegExp]> = [
  [
    "private key block",
    /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----\r?\n[A-Za-z0-9+/=\s:,-]*?[A-Za-z0-9+/]{16,}[A-Za-z0-9+/=\s:,-]*?-----END [A-Z ]*PRIVATE KEY( BLOCK)?-----/,
  ],
];

function findShapes(text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [name, shape] of SHAPES) {
      if (shape.test(line)) found.push(`${i + 1}: ${name}`);
    }
  });
  for (const [name, shape] of FILE_SHAPES) {
    const m = shape.exec(text);
    if (m) found.push(`${text.slice(0, m.index).split("\n").length}: ${name}`);
  }
  return found;
}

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

// Filler for the examples below, kept apart from the prefixes so that no line
// pairs a credential word with a long value.
const HEX32 = "0123456789abcdef".repeat(2);
const ALNUM40 = "0123456789abcdefghijABCDEFGHIJ0123456789";

// One example per shape, written in pieces as the fixtures elsewhere are.
// Joined, each is a whole token of its format; no piece is one on its own.
const EXAMPLES: Array<[string, string[]]> = [
  ["GitHub token", ["ghp_", "0123456789abcdefghijABCDEFGHIJ012345"]],
  ["GitHub token", ["ghs_", "0123456789abcdefghijABCDEFGHIJ012345"]],
  [
    "GitHub fine-grained token",
    ["github_pat_", "11ABCDEFG0123456789abc_", "0123456789abcdefghij".repeat(2), "0123456789abcdefghi"],
  ],
  ["GitLab token", ["glpat-", "0123456789abcdefABCD"]],
  ["Google API key", ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"]],
  ["Google OAuth client secret", ["GOCSPX-", "0123456789abcdefghijABCDEFGH"]],
  ["Google OAuth access token", ["ya29.", "a0AfB_byC1234567890abcdefg"]],
  ["Google service account key id", ['"private_key_id": "', "0123456789abcdef".repeat(2), '01234567"']],
  ["Google service account key", ['"private_key": "', "-----BEGIN PRIVATE", " KEY-----\\nMIIEvQ"]],
  ["Slack token", ["xoxb-", "123456789012-1234567890123-AbCdEfGh"]],
  ["Slack token", ["xoxe-", "1234567890-1234567890-AbCdEfGhIjKl"]],
  ["Slack config token", ["xoxe.xox", "p-1-AbCdEfGhIjKlMnOpQrStUv0123"]],
  ["Slack app token", ["xapp-", "1-A0123456789-0123456789-abcdef"]],
  ["Slack webhook", ["hooks.slack.com/services/", "T01234567/B01234567/AbCdEfGhIjKlMnOpQrStUvWx"]],
  ["Telegram bot token", ["123456789:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ"]],
  ["Telegram bot token", ["123456789:", "AAH1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv"]],
  ["Anthropic key", ["sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz"]],
  ["OpenAI key", ["sk-proj-", "abcdefghijklmnopqrst", "T3Blbk", "FJ", "abcdefghijklmnopqrst"]],
  ["OpenAI project key", ["sk-proj-", "abcdefghijklmnopqrstuvwxyz0123"]],
  ["OpenAI key marker", ["sk-abcdefghij0123", "T3Blbk", "FJ", "abcdefghij0123"]],
  ["Stripe key", ["sk_live_", "0123456789abcdefghijABCD"]],
  ["Stripe key", ["rk_live_", "0123456789abcdefghijABCD"]],
  ["Stripe key", ["sk_test_", "0123456789abcdefghijABCD"]],
  ["Stripe webhook secret", ["whsec_", "0123456789abcdefghijABCDEFGHIJ01"]],
  ["Twilio id", ["AC", "0123456789abcdef0123456789abcdef"]],
  ["Twilio id", ["SK", "0123456789ABCDEF0123456789abcdef"]],
  ["AWS access key id", ["AKIA", "IOSFODNN7EXAMPLE"]],
  ["AWS access key id", ["ASIA", "IOSFODNN7EXAMPLE"]],
  ["AWS secret access key", ["aws_secret_access_key = ", "wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"]],
  ["Azure storage key", ["AccountKey=", "0123456789abcdefghijABCDEFGHIJ0123456789+/=="]],
  ["Azure SAS signature", ["?sv=2022-11-02&s", "ig=", "0123456789abcdefghijABCDEFGHIJ%2F%3D"]],
  ["Azure connection string", ["DefaultEndpoints", "Protocol=https;AccountName=demo;"]],
  ["npm token", ["npm_", "0123456789abcdefghijABCDEFGHIJ012345"]],
  ["PyPI token", ["pypi-", "AgEIcHlwaS5vcmc", "0123456789abcdefghij".repeat(3)]],
  ["Hugging Face token", ["hf_", "abcdefghijABCDEFGHIJabcdefghijABCD"]],
  ["Shopify token", ["shpat_", "0123456789abcdef0123456789abcdef"]],
  ["Shopify token", ["shpss_", "0123456789abcdef0123456789abcdef"]],
  ["Shopify token", ["shpca_", "0123456789abcdef0123456789abcdef"]],
  ["SendGrid key", ["SG.", "0123456789abcdefghijAB", ".", "0123456789abcdefghijABCDEFGHIJ0123456789abc"]],
  ["Mailgun key", ["key-", HEX32]],
  ["Mailchimp key", ["0123456789abcdef0123456789abcdef", "-us", "12"]],
  ["Discord bot token", ["MTIzNDU2Nzg5MDEyMzQ1Njc4", ".", "GhIjKl", ".", "0123456789abcdefghijABCDEFGHIJ0123"]],
  ["Databricks token", ["dapi", HEX32]],
  ["Doppler token", ["dp.pt.", "0123456789abcdefghijABCDEFGHIJ0123456789abc"]],
  ["Postman key", ["PMAK-", "0123456789abcdef01234567", "-", "0123456789abcdef0123456789abcdef01"]],
  ["Square token", ["sq0atp-", "0123456789abcdefghijAB"]],
  ["Square token", ["sq0csp-", "0123456789abcdefghijABCDEFGHIJ0123456789abc"]],
  ["Square access token", ["EAAA", "0123456789abcdefghij".repeat(3)]],
  ["Dropbox token", ["sl.", "0123456789abcdefghij".repeat(7)]],
  ["Atlassian token", ["ATATT", "3xFfGF0aB-cD_eF=1A2B3C4D"]],
  ["Linear key", ["lin_api_", ALNUM40]],
  ["Notion token", ["secret_", ALNUM40, "abc"]],
  ["Notion token", ["ntn_", "0123456789abcdefghij".repeat(2), "ABCDEFGHIJabcde"]],
  ["Supabase token", ["sbp_", "0123456789abcdef0123456789abcdef01234567"]],
  ["Figma token", ["figd_", "0123456789abcdefghijABCDEFGHIJ0123456789"]],
  ["Grafana token", ["glc_", "0123456789abcdefghijABCDEFGHIJ0123456789"]],
  ["Grafana token", ["glsa_", "0123456789abcdefghijABCDEFGHIJ01", "_0123abcd"]],
  ["New Relic key", ["NRAK-", "0123456789ABCDEFGHIJ0123456"]],
  ["DigitalOcean token", ["dop_v1_", "0123456789abcdef".repeat(4)]],
  ["DigitalOcean token", ["doo_v1_", "0123456789abcdef".repeat(4)]],
  ["Pulumi token", ["pul-", "0123456789abcdef0123456789abcdef01234567"]],
  ["Fly token", ["fo1_", "0123456789abcdefghijABCDEFGHIJ0123456789abc"]],
  ["JSON web token", ["eyJhbGciOiJIUzI1NiJ9.", "eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXRlc3QtMTIzNDU"]],
  ["private key", ["-----BEGIN RSA PRIVATE", " KEY-----\\nMIIE"]],
  ["private key", ["-----BEGIN OPENSSH PRIVATE", " KEY-----\nb3BlbnNzaC1rZXk"]],
  [
    "private key block",
    ["-----BEGIN PRIVATE", " KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nAbCd0123+/==\n-----END PRIVATE KEY-----\n"],
  ],
];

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
      for (const hit of findShapes(text)) found.push(`${path.relative(ROOT, file)}:${hit}`);
    }
    expect(found).toEqual([]);
  });

  it("recognises each format when it is whole", () => {
    for (const [name, parts] of EXAMPLES) {
      const shape = [...SHAPES, ...FILE_SHAPES].find(([n]) => n === name)?.[1];
      expect(shape, name).toBeDefined();
      expect(shape!.test(parts.join("")), `${name}: ${parts.join("")}`).toBe(true);
    }
  });

  it("does not count a piece of a split value as a token", () => {
    for (const [name, parts] of EXAMPLES) {
      for (const part of parts) {
        expect(findShapes(part), `${name}: ${part}`).toEqual([]);
      }
    }
  });

  it("has an example for every shape", () => {
    const named = new Set(EXAMPLES.map(([n]) => n));
    for (const [name] of [...SHAPES, ...FILE_SHAPES]) {
      expect(named.has(name), name).toBe(true);
    }
  });
});
