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
    expect(matchesProtectedPath(foldPath("/Users/u/.\u1E9Eh/id_rsa"))).toBe(true);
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
      "/opt",
    ]) {
      expect(holdsProtectedPath(p), p).toBe(true);
    }
    // The app folders are protected entries themselves.
    expect(matchesProtectedPath("/applications/x.app")).toBe(true);
    expect(matchesProtectedPath("/users/u/applications")).toBe(true);
    for (const p of [
      "/users/u/projects",
      "/users/u/.config/gh/hosts.yml",
      "/users/u/projects/.config",
    ]) {
      expect(holdsProtectedPath(p), p).toBe(false);
    }
  });

  it("protects code-on-start entries and the whole Python user site", () => {
    for (const p of [
      "/Users/u/Library/Python/3.9/lib/python/site-packages/evil.pth",
      "/Users/u/Library/Python/3.12/lib/python/site-packages/usercustomize.py",
      "~/Library/Python/3.9/lib/python/site-packages/sitecustomize/__init__.py",
      "/Users/u/.local/lib/python3.12/site-packages/x.PTH",
      "/Users/u/Library/Python/3.9/lib/python/site-packages/requests/api.py",
      "/Users/u/.local/lib/python3.12/site-packages/a/b.pth",
      "/Users/u/.jupyter/jupyter_server_config.py",
      "/Users/u/.jupyter/custom/custom.js",
      "/Users/u/Library/Jupyter/labextensions/x/package.json",
      "/Users/u/.psqlrc",
      "/Users/u/.zshrc.d/path.zsh",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    for (const p of [
      "/Users/u/.jupyter/lab/user-settings/x.json",
      "/Users/u/project/site-packages/x.pth",
      "/Users/u/project/.venv/lib/python3.12/site-packages/a/b.py",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(false);
    }
    expect(holdsProtectedPath(foldPath("/Users/u/Library"))).toBe(true);
    expect(holdsProtectedPath(foldPath("/Users/u/project/.venv"))).toBe(false);
  });

  it("protects zsh's startup names in every folder", () => {
    for (const p of [
      "/Users/u/projects/app/.zshrc",
      "/Users/u/dots/zsh/.ZPROFILE",
      "/tmp/x/.zlogin",
      "/Users/u/a/.zshenv",
      "/Users/u/a/.zlogout",
      "/Users/u/a/.zcompdump-host-5.9",
      "/Users/u/a/.zsh_history",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    for (const p of [
      "/Users/u/projects/app/zshrc",
      "/Users/u/projects/app/.zshrc.sample",
      "/Users/u/projects/app/.bashrc",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(false);
    }
  });

  it("protects Node's fallback module folders in home, not in projects", () => {
    for (const p of [
      "/Users/u/node_modules/supports-color/index.js",
      "~/node_modules",
      "/Users/u/.node_modules/x.js",
      "/Users/u/.node_libraries/x/index.js",
      "/Users/u/Library/node_modules/x/index.js",
      "/Users/u/Library/Application Support/node_modules/x/index.js",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    for (const p of [
      "/Users/u/proj/node_modules/x/index.js",
      "/Users/u/Documents/app/node_modules/.bin/x",
      "/Users/u/node_modules_old/x.js",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(false);
    }
    expect(holdsProtectedPath(foldPath("/Users/u/Library/Application Support"))).toBe(
      true,
    );
    expect(holdsProtectedPath(foldPath("/Users/u/proj"))).toBe(false);
  });

  it("protects what programs outside the sandbox run later, from the same inventory", () => {
    for (const p of [
      "/Users/u/.zcompdump-host-5.9",
      "/Users/u/.cache/p10k-instant-prompt-u.zsh",
      "/Users/u/.config/zsh/.zshrc",
      "/Users/u/.gradle/init.gradle.kts",
      "/Users/u/.sbt/1.0/global.sbt",
      "/Users/u/.rustup/toolchains/stable/bin/rustc",
      "/Users/u/.nvm/versions/node/v20/bin/node",
      "/Users/u/go/bin/gopls",
      "/Users/u/.ollama/models/manifests/x",
      "/Users/u/.cache/huggingface/hub/x",
      "/Users/u/.npm/_npx/0a/node_modules/x/index.js",
      "/Users/u/.cache/uv/archive-v0/x",
      "/Users/u/Library/Caches/ms-playwright/chromium-1/chrome",
      "/Users/u/Library/Caches/pnpm/dlx/x",
      "/opt/homebrew/bin/git",
      "/opt/homebrew/Cellar/git/1/bin/git",
      "/Applications/Evil.app",
      "~/Applications/Evil.app",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    for (const p of [
      "/opt/homebrew/var/log/x",
      "/Users/u/.cargo/registry/cache/x",
      "/Users/u/proj/go/bin/x",
      "/Users/u/proj/applications/x",
      "/Users/u/.cache/pip/x",
      "/Users/u/Library/Caches/pnpm/metadata/x.json",
      "/Users/u/Library/pnpm/store/x",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(false);
    }
  });

  it("counts inventory rows in home and its anyDepth names anywhere", () => {
    for (const p of [
      "/Users/u/.tool-versions",
      "/Users/u/.config/vim/vimrc",
      "/Users/u/.homebrew/brew.env",
      "/Users/u/Library/Jupyter/kernels/k/kernel.json",
      "/Users/u/.vscode-oss/extensions/x",
      "/Users/u/Library/Application Support/Google/AndroidStudio2024.1/plugins/x",
      "/Users/u/.zfunc/_x",
      "/Users/u/bin/git",
      "/Users/u/.rvm/scripts/rvm",
      "/Users/u/sdk/go1.22.0/bin/go",
      "../.bashrc",
      "../../.zshrc",
      "/Users/u/proj/.envrc",
      "/Users/u/proj/.claude/settings.json",
      "/Users/u/proj/.yarnrc",
      "/Users/u/proj/.huskyrc",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    for (const p of [
      "/Users/u/proj/.tool-versions",
      "/Users/u/proj/.config/vim/vimrc",
      "/Users/u/proj/bin/build.sh",
      "/Users/u/.rvm/log/x",
      "/Users/u/flutter/bin/cache/artifacts/x",
      "/Users/u/.dotnet/TelemetryStorageService/x",
      "proj/.bashrc",
    ]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(false);
    }
  });

  it("protects names with a protected ending anywhere", () => {
    for (const p of ["/Users/u/.zshrc.zwc", "/Users/u/x/y.ZWC/z", "/tmp/a.zwc"]) {
      expect(matchesProtectedPath(foldPath(p)), p).toBe(true);
    }
    expect(matchesProtectedPath(foldPath("/Users/u/proj/a.zwc.txt"))).toBe(false);
  });

  it("reads the data volume's spelling of home as home", () => {
    expect(
      matchesProtectedPath(
        foldPath("/System/Volumes/Data/Users/u/.local-llm-app/secrets.json"),
      ),
    ).toBe(true);
    expect(
      matchesProtectedPath(foldPath("/System/Volumes/Data/private/etc/hosts")),
    ).toBe(true);
    expect(
      isHomeConfigLocation(foldPath("/System/Volumes/Data/Users/u/.myrc")),
    ).toBe(true);
    expect(
      matchesProtectedPath(
        foldPath("/System/Volumes/Data/Users/u/Documents/a.md"),
      ),
    ).toBe(false);
    expect(foldPath("/System/Volumes/Data/x")).toBe("/system/volumes/data/x");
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
    expect(isLookalikeHiddenName(".pgpa\u1E9E")).toBe(true);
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
