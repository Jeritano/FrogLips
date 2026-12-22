/**
 * Behavior-snapshot battery (security-manifest dedup, Step 0).
 *
 * Pins the CURRENT TS-side security catalogs so the manifest migration
 * (Steps 1-6) can be proven behavior-preserving:
 *   - the role-framing token catalog `untrusted-fence` strips (Step 4 unifies
 *     it with the Rust injection scanner via the manifest — ADDITIVE only), and
 *   - the `matchesPolicyPattern` glob matcher verdicts (Step 5 adds a
 *     cross-language parity fixture; the matcher itself stays twin code).
 *
 * Step 4 widens the stripped-token set (more caught, never fewer): the
 * "additive" assertions below check that EVERY token stripped today is still
 * stripped after the migration.
 */
import { describe, expect, it } from "vitest";
import { ROLE_FRAMING_TOKENS, stripRoleFraming } from "../untrusted-fence";
import { matchesPolicyPattern } from "../runner";
import { classifyToolRisk } from "../dispatch";
import policyFixture from "../../../../src-tauri/policy-matcher-fixture.json";

/** The exact token set the TS fence stripped at Step 0 (pre-manifest). Step 4
 *  may only ADD to the live catalog — every token here must still be neutered. */
const STEP0_ROLE_FRAMING_TOKENS = [
  "<|im_start|>",
  "<|im_end|>",
  "<|start_header_id|>",
  "<|end_header_id|>",
  "<|eot_id|>",
  "<|begin_of_text|>",
  "<|end_of_text|>",
  "<|system|>",
  "<|user|>",
  "<|assistant|>",
  "[INST]",
  "[/INST]",
  "<<SYS>>",
  "<</SYS>>",
  "<start_of_turn>",
  "<end_of_turn>",
  "<|end|>",
] as const;

describe("role-framing token catalog (snapshot, additive)", () => {
  it("still strips every Step-0 token (no regression)", () => {
    for (const tok of STEP0_ROLE_FRAMING_TOKENS) {
      const out = stripRoleFraming(`before ${tok} after`);
      expect(out).not.toContain(tok);
      expect(out).toContain("[stripped-role-token]");
    }
  });

  it("the live catalog is a SUPERSET of the Step-0 catalog", () => {
    for (const tok of STEP0_ROLE_FRAMING_TOKENS) {
      expect(ROLE_FRAMING_TOKENS as readonly string[]).toContain(tok);
    }
  });

  it("still strips stray untrusted-data fence tags", () => {
    expect(stripRoleFraming("x <untrusted-data> y </untrusted-data> z")).toBe(
      "x  y  z",
    );
  });
});

/* Policy-matcher fixture battery: (path, pattern) → verdict, loaded from the
 * SAME checked-in JSON the Rust twin parity test (policy.rs) reads, so the two
 * intentionally-twinned implementations cannot drift (Step 5). */
describe("matchesPolicyPattern fixture (cross-language parity)", () => {
  it("produces the pinned verdict for every fixture row", () => {
    type Case = {
      path: string;
      pattern: string;
      expect?: boolean;
      deny?: boolean;
      allow?: boolean;
    };
    for (const c of policyFixture.cases as Case[]) {
      const deny = c.deny ?? c.expect;
      const allow = c.allow ?? c.expect;
      expect(deny, `${c.path} ${c.pattern}`).toBeTypeOf("boolean");
      expect(matchesPolicyPattern(c.path, c.pattern, "deny"), c.path).toBe(deny);
      expect(matchesPolicyPattern(c.path, c.pattern, "allow"), c.path).toBe(allow);
      expect(matchesPolicyPattern(c.path, c.pattern), c.path).toBe(allow);
    }
  });
});

/* Step 5: the write-confirmation risk badge (`classifyToolRisk`) now sources
 * its sensitive-path set from the manifest, so it fires on a SUPERSET of the
 * old hard-coded checks — additive, no gate weakened. */
describe("risk-badge sensitive-path superset (Step 5)", () => {
  const home = "/Users/tester";

  it("still escalates the paths the old hard-coded checks caught", async () => {
    for (const sub of [
      ".ssh/authorized_keys",
      ".aws/credentials",
      ".gnupg/secring.gpg",
      ".zshrc",
      "Library/LaunchAgents/x.plist",
    ]) {
      expect(
        await classifyToolRisk("write_file", { path: `${home}/${sub}` }),
      ).toBe("destructive");
    }
    // System dirs + bundle extensions (UX-only extras) still fire.
    expect(await classifyToolRisk("write_file", { path: "/etc/hosts" })).toBe(
      "destructive",
    );
    expect(
      await classifyToolRisk("write_file", { path: "/usr/local/bin/x" }),
    ).toBe("destructive");
    expect(
      await classifyToolRisk("write_file", { path: `${home}/Foo.app/x` }),
    ).toBe("destructive");
  });

  it("escalates format_code on a sensitive path like any other write", async () => {
    expect(
      await classifyToolRisk("format_code", { path: `${home}/.zshrc` }),
    ).toBe("destructive");
    expect(
      await classifyToolRisk("format_code", {
        path: `${home}/Library/LaunchAgents/x.json`,
      }),
    ).toBe("destructive");
    expect(
      await classifyToolRisk("format_code", { path: `${home}/proj/src/a.ts` }),
    ).not.toBe("destructive");
  });

  it("now ALSO escalates manifest paths the old checks missed (superset)", async () => {
    for (const sub of [
      ".docker/config.json",
      ".kube/config",
      ".pypirc",
      ".netrc",
      ".config/gh/hosts.yml",
      ".config/gcloud/creds.db",
      "Library/Application Support/Google/Chrome/Default/Cookies",
      "Library/Application Support/Firefox/profiles.ini",
      "Library/Cookies/Cookies.binarycookies",
      "Library/Application Support/Froglips/db.sqlite",
      ".local-llm-app/secrets.json",
    ]) {
      expect(
        await classifyToolRisk("write_file", { path: `${home}/${sub}` }),
      ).toBe("destructive");
    }
    // Credential basenames anywhere also escalate.
    expect(
      await classifyToolRisk("write_file", { path: `${home}/proj/.env.local` }),
    ).toBe("destructive");
    expect(
      await classifyToolRisk("write_file", {
        path: `${home}/proj/credentials.json`,
      }),
    ).toBe("destructive");
  });

  it("leaves ordinary workspace writes at normal risk", async () => {
    expect(
      await classifyToolRisk("write_file", {
        path: `${home}/projects/app/src/main.ts`,
      }),
    ).toBe("normal");
    // A prefix-sibling of a protected dir must NOT match (component-anchored).
    // Checked below home's top level: a hidden folder directly in home is now
    // a startup/config location in its own right (see the next block).
    expect(
      await classifyToolRisk("write_file", {
        path: `${home}/projects/.sshfoo/notes.txt`,
      }),
    ).toBe("normal");
  });
});

describe("risk badge: new protected rows, folding, moves and home config", () => {
  const home = "/Users/tester";
  const risk = (
    tool: string,
    args: Record<string, unknown>,
    ctx?: { workspaceRoot?: string | null },
  ) => classifyToolRisk(tool, args, ctx);

  it("escalates writes to token stores, startup files and other browsers", async () => {
    for (const sub of [
      ".git-credentials",
      ".cache/huggingface/token",
      ".cargo/credentials.toml",
      ".tauri/release.key",
      ".zlogin",
      ".config/fish/config.fish",
      ".config/git/config",
      ".claude/settings.json",
      "Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies",
      "Library/WebKit/com.joseph.froglips/x",
    ]) {
      expect(await risk("write_file", { path: `${home}/${sub}` })).toBe(
        "destructive",
      );
    }
    expect(
      await risk("write_file", { path: `${home}/proj/keys/id_ed25519` }),
    ).toBe("destructive");
    expect(await risk("write_file", { path: `${home}/proj/.npmrc` })).toBe(
      "destructive",
    );
  });

  it("folds Unicode spellings macOS treats as the protected name", async () => {
    for (const p of [
      `${home}/.z\u017Fhenv`,
      `${home}/.\u017F\u017Fh/authorized_keys`,
      `${home}/.\u212Aube/config`,
      `${home}/proj/.e\u200Cnv`,
    ]) {
      expect(await risk("write_file", { path: p }), p).toBe("destructive");
    }
    // A hidden name whose spelling folds to plain ASCII is flagged anywhere,
    // even when unlisted; a Cyrillic letter is a different name on disk.
    expect(
      await risk(
        "write_file",
        { path: "/w/proj/.prettierr\u0441" },
        { workspaceRoot: "/w/proj" },
      ),
    ).toBe("normal");
    expect(
      await risk(
        "write_file",
        { path: "/w/proj/.e\u017Flintrc" },
        { workspaceRoot: "/w/proj" },
      ),
    ).toBe("destructive");
  });

  it("escalates moving a folder that holds protected files", async () => {
    for (const from of [
      `${home}/.config`,
      `${home}/.docker/`,
      `${home}/Library/Application Support/Google`,
      `${home}`,
      "~",
    ]) {
      expect(await risk("move_path", { from, to: `${home}/x` }), from).toBe(
        "destructive",
      );
    }
    expect(
      await risk(
        "move_path",
        { from: `${home}/projects/app/old`, to: `${home}/projects/app/new` },
        { workspaceRoot: `${home}/projects/app` },
      ),
    ).toBe("normal");
  });

  it("escalates moving a folder to where protected entries would sit inside", async () => {
    for (const to of [
      `${home}/.cargo`,
      `${home}/.config`,
      `${home}/Library/Application Support/Google`,
    ]) {
      expect(
        await risk(
          "move_path",
          { from: `${home}/projects/app/prep`, to },
          { workspaceRoot: home },
        ),
        to,
      ).toBe("destructive");
    }
  });

  it("checks every path of write_files and apply_patch", async () => {
    expect(
      await risk("write_files", {
        files: [
          { path: `${home}/projects/app/a.ts`, content: "" },
          { path: `${home}/.ssh/authorized_keys`, content: "" },
        ],
      }),
    ).toBe("destructive");
    // Relative diff paths land in home when no workspace is chosen.
    expect(
      await risk("apply_patch", {
        patch: "--- /dev/null\n+++ b/.zlogin\n@@ -0,0 +1 @@\n+x\n",
      }),
    ).toBe("destructive");
    expect(
      await risk(
        "apply_patch",
        { patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n" },
        { workspaceRoot: `${home}/projects/app` },
      ),
    ).toBe("normal");
  });

  it("treats hidden folders in home and ~/Library as config locations", async () => {
    expect(await risk("write_file", { path: `${home}/.myapp/rc` })).toBe(
      "destructive",
    );
    expect(await risk("make_dir", { path: "~/Library/Services/x" })).toBe(
      "destructive",
    );
    // Unless the chosen workspace is that folder.
    expect(
      await risk(
        "write_file",
        { path: `${home}/.dotfiles/zsh/aliases.zsh` },
        { workspaceRoot: `${home}/.dotfiles` },
      ),
    ).toBe("normal");
    // Choosing home itself as the workspace does not waive it.
    expect(
      await risk(
        "write_file",
        { path: `${home}/.myapp/rc` },
        { workspaceRoot: home },
      ),
    ).toBe("destructive");
  });
});
