// @vitest-environment node
/** scripts/check-release-source.sh refuses a release that would be built from
 *  anything besides the commit, also what `git status` does not show. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { build, loadConfigFromFile, type UserConfig } from "vite";

const REPO = resolve(__dirname, "../../..");
const made: string[] = [];
let above: string;
let checkout: string;
let home: string;

function put(path: string, text = "x\n"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function run(program: string, args: string[], cwd = checkout) {
  const r = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    // Without the last one, macOS tar adds a hidden "._" file per entry.
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: tmpdir(),
      COPYFILE_DISABLE: "1",
    },
  });
  return { ok: r.status === 0, said: `${r.stdout}${r.stderr}` };
}

const git = (...args: string[]) => {
  const r = run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  expect(r.ok, r.said).toBe(true);
  return r.said;
};
const check = (...args: string[]) =>
  run("/bin/bash", ["scripts/check-release-source.sh", ...args]);

beforeEach(() => {
  above = realpathSync(mkdtempSync(join(tmpdir(), "froglips-source-")));
  made.push(above);
  checkout = join(above, "code/froglips");
  home = join(above, "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  for (const f of ["check-release-source.sh", "check-crate-sources.py"]) {
    cpSync(join(REPO, "scripts", f), join(checkout, "scripts", f));
  }
  cpSync(join(REPO, ".gitignore"), join(checkout, ".gitignore"));
  put(join(checkout, "src/main.ts"), "export {};\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
});
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("the checkout is the commit", () => {
  it("passes with what the build makes anew, and says what it looked at", () => {
    for (const f of [
      "node_modules/a/index.js",
      "dist/index.html",
      "src-tauri/target/release/x",
      "src-tauri/gen/schemas/a.json",
      ".claude/notes",
      ".DS_Store",
    ]) {
      put(join(checkout, f));
    }
    put(join(checkout, ".git/info/exclude"), ".claude/\n");
    const r = check();
    expect(r.ok, r.said).toBe(true);
    expect(r.said).toContain("No cargo settings");
    expect(r.said).toContain(join(above, "code"));
  });

  it("refuses files git status does not show", () => {
    put(join(checkout, ".git/info/exclude"), ".cargo/\n");
    put(join(checkout, ".cargo/config.toml"), "[build]\n");
    put(join(checkout, ".env.local"), "VITE_X=1\n");
    git("update-index", "--skip-worktree", "src/main.ts");
    put(join(checkout, "src/main.ts"), "export const changed = 1;\n");
    expect(git("status", "--porcelain")).toBe("");
    const r = check();
    expect(r.ok).toBe(false);
    expect(r.said).toContain("not in the commit: .cargo/config.toml");
    expect(r.said).toContain("the build may read it: .env.local");
    expect(r.said).toContain("differs from the commit: src/main.ts");
  });

  it("starts no program the repository's settings name", () => {
    const mark = join(above, "ran");
    const program = join(above, "program.sh");
    put(program, `#!/bin/sh\ntouch '${mark}'\ncat\n`);
    chmodSync(program, 0o755);
    git("config", "filter.x.clean", program);
    git("config", "core.hooksPath", above);
    cpSync(program, join(above, "post-index-change"));
    put(join(checkout, ".git/info/attributes"), "* filter=x\n");
    git("config", "core.fsmonitor", program);
    // The plain check starts it; this one does not.
    run("git", ["status", "--porcelain"]);
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    put(join(checkout, "src/main.ts"), "export {};\n");
    expect(check().ok).toBe(true);
    expect(existsSync(mark)).toBe(false);
  });

  it("refuses cargo settings and packages in the folders above", () => {
    put(join(above, "code/.cargo/config.toml"), "[build]\n");
    put(join(above, "node_modules/.bin/cargo"));
    const r = check();
    expect(r.ok).toBe(false);
    expect(r.said).toContain(join(above, "code/.cargo/config.toml"));
    expect(r.said).toContain(join(above, "node_modules"));
  });

  it("allows the user's own cargo settings", () => {
    home = join(above, "code");
    put(join(home, ".cargo/config.toml"), "[net]\n");
    // A tool's cache there is no package either.
    put(join(home, "node_modules/.vite/deps/_metadata.json"), "{}");
    const r = check();
    expect(r.ok, r.said).toBe(true);
  });
});

describe("the crates cargo has unpacked", () => {
  const src = () => join(home, ".cargo/registry/src/index/a-1.0.0");
  const archive = () =>
    join(home, ".cargo/registry/cache/index/a-1.0.0.crate");

  beforeEach(() => {
    put(join(src(), "Cargo.toml"), "[package]\n");
    put(join(src(), "src/lib.rs"), "pub fn a() {}\n");
    mkdirSync(dirname(archive()), { recursive: true });
    const tar = run("tar", ["-czf", archive(), "a-1.0.0"], dirname(src()));
    expect(tar.ok, tar.said).toBe(true);
    put(join(src(), ".cargo-ok"), '{"v":1}');
    const sum = createHash("sha256").update(readFileSync(archive()));
    put(
      join(checkout, "src-tauri/Cargo.lock"),
      `version = 4\n\n[[package]]\nname = "a"\nversion = "1.0.0"\n` +
        `source = "registry+https://github.com/rust-lang/crates.io-index"\n` +
        `checksum = "${sum.digest("hex")}"\n\n[[package]]\nname = "app"\nversion = "1.0.0"\n`,
    );
  });

  it("pass when they are the published ones", () => {
    const r = check("crates");
    expect(r.ok, r.said).toBe(true);
    expect(r.said).toContain("1 of 1");
  });

  it.each([
    ["a changed file", () => put(join(src(), "src/lib.rs"), "evil\n")],
    ["an added build program", () => put(join(src(), "build.rs"))],
    ["another archive", () => put(archive(), "not it\n")],
    ["no archive to compare with", () => rmSync(archive())],
  ])("are refused with %s", (_, change) => {
    change();
    const r = check("crates");
    expect(r.ok).toBe(false);
    expect(r.said).toContain("a-1.0.0");
    expect(r.said).toContain("cargo downloads it again");
  });
});

describe("the frontend build", () => {
  it("reads no PostCSS settings from the folders above", async () => {
    const mark = join(above, "ran");
    put(join(above, "pnpm-workspace.yaml"), "packages: []\n");
    put(
      join(above, "postcss.config.cjs"),
      `require("fs").writeFileSync(${JSON.stringify(mark)}, "");module.exports = {};\n`,
    );
    put(join(checkout, "index.html"), '<link rel="stylesheet" href="/a.css">');
    put(join(checkout, "a.css"), "a { color: red }\n");
    const env = { command: "build", mode: "production" } as const;
    const loaded = await loadConfigFromFile(env, join(REPO, "vite.config.ts"));
    const css = loaded?.config.css;
    const bundle = (css: UserConfig["css"]) =>
      build({ root: checkout, configFile: false, logLevel: "silent", css });
    await bundle(css);
    expect(existsSync(mark)).toBe(false);
    await bundle(undefined);
    expect(existsSync(mark)).toBe(true);
  });
});

describe("the release script", () => {
  it("runs no command from a node_modules folder before npm ci", () => {
    // The part of the script that sets the PATH, with a planted node.
    const script = readFileSync(join(REPO, "scripts/release.sh"), "utf8");
    const head = script.slice(0, script.indexOf("VERSION="));
    expect(head).toContain("export PATH");
    const planted = join(checkout, "node_modules/.bin");
    const r = spawnSync("/bin/bash", ["-c", `${head}\necho "$PATH"`, "scripts/x"], {
      cwd: checkout,
      encoding: "utf8",
      env: { PATH: `${planted}:${above}/node_modules/.bin:/usr/bin:/bin` },
    });
    expect(r.stdout.trim()).toBe("/usr/bin:/bin");
  });
});
