import { describe, expect, it } from "vitest";
import {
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
