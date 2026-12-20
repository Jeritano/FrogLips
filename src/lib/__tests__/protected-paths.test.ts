import { describe, expect, it } from "vitest";
import {
  foldName,
  foldPath,
  holdsProtectedPath,
  isCredentialName,
  isHomeConfigLocation,
  isLookalikeHiddenName,
  matchesProtectedPath,
} from "../protected-paths";
import fixture from "../../../src-tauri/name-folding-fixture.json";

describe("protected-paths", () => {
  it("folds names exactly like the Rust gate (shared fixture)", () => {
    for (const c of fixture.cases) {
      expect(foldName(c.name), JSON.stringify(c.name)).toBe(c.folded);
    }
  });

  it("matches protected entries component-wise after folding", () => {
    expect(matchesProtectedPath(foldPath("/Users/u/.SSH/id_rsa"))).toBe(true);
    expect(matchesProtectedPath(foldPath("/Users/u/.\u017F\u017Fh"))).toBe(true);
    expect(matchesProtectedPath(foldPath("/etc/hosts"))).toBe(true);
    expect(matchesProtectedPath(foldPath("/Users/u/.sshx/a"))).toBe(false);
    expect(matchesProtectedPath(foldPath("/etcx/a"))).toBe(false);
  });

  it("knows which folders hold protected entries", () => {
    for (const p of [
      "~",
      "/users/u",
      "/users/u/.config",
      "/users/u/.config/",
      "/users/u/library/application support/google",
      "/applications",
    ]) {
      expect(holdsProtectedPath(p), p).toBe(true);
    }
    for (const p of [
      "/users/u/projects",
      "/users/u/.config/gh/hosts.yml",
      "/users/u/projects/.config",
    ]) {
      expect(holdsProtectedPath(p), p).toBe(false);
    }
  });

  it("applies credential name rules with prefixes, suffixes and exact names", () => {
    for (const n of [
      "a/.env.local",
      "credentials.toml",
      "id_ed25519",
      ".zsh_history",
      "cert.p12",
      ".pgpass",
    ]) {
      expect(isCredentialName(foldPath(n)), n).toBe(true);
    }
    for (const n of ["identity.ts", "history.md", "README.md", "env.ts"]) {
      expect(isCredentialName(foldPath(n)), n).toBe(false);
    }
  });

  it("flags only hidden names whose spelling folds to plain ASCII", () => {
    expect(isLookalikeHiddenName(".z\u017Fhenv")).toBe(true);
    expect(isLookalikeHiddenName(".zshenv")).toBe(false);
    expect(isLookalikeHiddenName("Stra\u00DFe.md")).toBe(false);
    expect(isLookalikeHiddenName(".caf\u00E9")).toBe(false);
  });

  it("treats hidden home entries and ~/Library as config locations", () => {
    expect(isHomeConfigLocation("~/.myapp/rc")).toBe(true);
    expect(isHomeConfigLocation("/users/u/library/x")).toBe(true);
    expect(isHomeConfigLocation("/users/u/projects/.github/x")).toBe(false);
    expect(
      isHomeConfigLocation(
        foldPath("/Users/u/Library/Mobile Documents/com~apple~CloudDocs/a.md"),
      ),
    ).toBe(false);
    expect(
      isHomeConfigLocation(foldPath("/Users/u/Library/CloudStorage/Dropbox/a")),
    ).toBe(false);
    expect(
      isHomeConfigLocation("/users/u/.dotfiles/x", "/Users/u/.dotfiles"),
    ).toBe(false);
    expect(isHomeConfigLocation("/users/u/.myapp/x", "/Users/u")).toBe(true);
    // A workspace above home is no narrower than home.
    expect(isHomeConfigLocation("/users/u/.myapp/x", "/")).toBe(true);
    expect(isHomeConfigLocation("/users/u/.myapp/x", "/Users/")).toBe(true);
    expect(isHomeConfigLocation("/users/u/projects/x", "/")).toBe(false);
  });
});
