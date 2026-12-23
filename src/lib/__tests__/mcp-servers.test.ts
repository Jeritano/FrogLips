import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, McpServerConfig } from "../../types";

vi.mock("../tauri-api", () => ({
  api: {
    mcpStartServer: vi.fn(async () => []),
    mcpStartRemoteServer: vi.fn(async () => []),
    mcpStopServer: vi.fn(async () => undefined),
    mcpRemoveServer: vi.fn(async () => undefined),
  },
}));

import { api } from "../tauri-api";
import {
  readCachedConfigs,
  reconcileConfigs,
  persistConfigs,
  startMcpConfig,
  removeMcpConfig,
  setMcpEnabled,
  saveStartedConfig,
  normalizeServerName,
  isPlaceholder,
  migrateLegacyMcpCache,
  parseFileVariables,
  variablesInEnvironment,
  fileVariableKey,
  environmentNote,
} from "../mcp-servers";

/*
 * The split-brain fix: settings.json is authoritative, localStorage is a
 * pre-paint cache only. These pin the reconcile/migration logic so a profile
 * predating the change can't lose its configured servers, and so a stale cache
 * can't resurrect a server the settings.json truth no longer lists.
 */

// The test runtime's global `localStorage` (Node's experimental, file-backed
// Web Storage) only partially implements the Storage API (clear() throws).
// Install a clean in-memory Storage so the helpers and assertions share one
// deterministic store (matching usePersistedState's test harness).
const __store = new Map<string, string>();
const memoryStorage: Storage = {
  getItem: (k) => (__store.has(k) ? __store.get(k)! : null),
  setItem: (k, v) => {
    __store.set(k, String(v));
  },
  removeItem: (k) => {
    __store.delete(k);
  },
  clear: () => {
    __store.clear();
  },
  key: (i) => Array.from(__store.keys())[i] ?? null,
  get length() {
    return __store.size;
  },
};
Object.defineProperty(globalThis, "localStorage", {
  value: memoryStorage,
  configurable: true,
});

// Legacy full-config cache written by older versions (migration source only).
const LS_KEY = "mcp.servers";
const INDEX_KEY = "mcp.servers.index";

const SRV = (name: string, command = "npx"): McpServerConfig => ({
  name,
  command,
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("readCachedConfigs", () => {
  it("returns [] when the cache is empty", () => {
    expect(readCachedConfigs()).toEqual([]);
  });

  it("parses a well-formed cached list", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("fs"), SRV("git")]));
    expect(readCachedConfigs().map((c) => c.name)).toEqual(["fs", "git"]);
  });

  it("drops malformed entries and never throws on garbage", () => {
    localStorage.setItem(
      LS_KEY,
      JSON.stringify([SRV("ok"), { command: "x" }, "nope", null]),
    );
    expect(readCachedConfigs().map((c) => c.name)).toEqual(["ok"]);
  });

  it("falls back to [] on corrupt JSON", () => {
    localStorage.setItem(LS_KEY, "{not json");
    expect(readCachedConfigs()).toEqual([]);
  });
});

describe("reconcileConfigs", () => {
  it("settings.json wins when it has servers, and refreshes the cache", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("stale")]));
    const settings: AppSettings = { mcp_servers: [SRV("fs"), SRV("git")] };
    const { configs, migrated } = reconcileConfigs(settings);
    expect(migrated).toBe(false);
    expect(configs.map((c) => c.name)).toEqual(["fs", "git"]);
    // Cache mirrors the authoritative set (stale entry gone).
    expect(readCachedConfigs().map((c) => c.name)).toEqual(["fs", "git"]);
  });

  it("adopts the cache (migrated=true) when settings.json is empty", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("legacy")]));
    const { configs, migrated } = reconcileConfigs({ mcp_servers: [] });
    expect(migrated).toBe(true);
    expect(configs.map((c) => c.name)).toEqual(["legacy"]);
  });

  it("adopts the cache when settings.json has no mcp_servers field", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("legacy")]));
    const { configs, migrated } = reconcileConfigs({});
    expect(migrated).toBe(true);
    expect(configs.map((c) => c.name)).toEqual(["legacy"]);
  });

  it("returns [] and clears the cache when both are empty", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([]));
    const { configs, migrated } = reconcileConfigs({ mcp_servers: [] });
    expect(migrated).toBe(false);
    expect(configs).toEqual([]);
    expect(readCachedConfigs()).toEqual([]);
  });

  it("treats a null settings (settings_get failed) as empty → cache fallback", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("legacy")]));
    const { configs, migrated } = reconcileConfigs(null);
    expect(migrated).toBe(true);
    expect(configs.map((c) => c.name)).toEqual(["legacy"]);
  });
});

describe("persistConfigs", () => {
  it("writes settings.json (authoritative) and mirrors the cache", async () => {
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    const list = [SRV("fs")];
    await persistConfigs(list, update);
    expect(update).toHaveBeenCalledWith({ mcp_servers: list });
    expect(readCachedConfigs().map((c) => c.name)).toEqual(["fs"]);
  });

  it("rejects and leaves the cache untouched when the settings write fails", async () => {
    // A failed save must surface to the caller (so the UI can say so and keep
    // showing the real state) instead of pretending the change was made.
    localStorage.setItem(INDEX_KEY, JSON.stringify([]));
    const update = vi.fn(async () => {
      throw new Error("ipc down");
    });
    await expect(persistConfigs([SRV("fs")], update)).rejects.toThrow(
      "ipc down",
    );
    expect(readCachedConfigs()).toEqual([]);
  });

  it("saves a mixed list of local and remote servers", async () => {
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    const list: McpServerConfig[] = [
      SRV("fs"),
      { name: "notes", command: "", url: "https://mcp.example.com/mcp", enabled: true },
    ];
    await persistConfigs(list, update);
    expect(update).toHaveBeenCalledWith({ mcp_servers: list });
    const cached = readCachedConfigs();
    expect(cached.map((c) => [c.name, c.transport])).toEqual([
      ["fs", "stdio"],
      ["notes", "remote"],
    ]);
  });

  it("refuses to save pre-paint placeholders over the real list", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([SRV("fs")]));
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    const placeholders = readCachedConfigs();
    expect(placeholders.every(isPlaceholder)).toBe(true);
    await expect(persistConfigs(placeholders, update)).rejects.toThrow(
      /still loading/,
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe("secrets stay out of webview storage", () => {
  const secretCfg: McpServerConfig = {
    name: "gh",
    command: "npx",
    args: ["-y", "server-github", "--token", "ghp_ARGSECRET"],
    env: { GITHUB_TOKEN: "ghp_ENVSECRET" },
    enabled: true,
  };
  const remoteCfg: McpServerConfig = {
    name: "notes",
    command: "",
    url: "https://mcp.example.com/mcp?api_key=URLSECRET",
  };

  function storageDump(): string {
    return [LS_KEY, INDEX_KEY]
      .map((k) => localStorage.getItem(k) ?? "")
      .join("\n");
  }

  it("the pre-paint index never holds env, args, command or url", async () => {
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    await persistConfigs([secretCfg, remoteCfg], update);
    const dump = storageDump();
    for (const secret of ["ENVSECRET", "ARGSECRET", "URLSECRET", "npx"]) {
      expect(dump).not.toContain(secret);
    }
    expect(readCachedConfigs().map((c) => c.name)).toEqual(["gh", "notes"]);
  });

  it("purges the legacy full cache once settings.json holds the list", () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    reconcileConfigs({ mcp_servers: [secretCfg] });
    expect(localStorage.getItem(LS_KEY)).toBeNull();
    expect(storageDump()).not.toContain("ENVSECRET");
  });

  it("migrates the legacy cache disabled, then purges it after saving", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    const { configs, migrated } = reconcileConfigs({ mcp_servers: [] });
    expect(migrated).toBe(true);
    // Imported entries never start on their own (nothing was approved).
    expect(configs.map((c) => c.enabled)).toEqual([false]);
    expect(configs[0].env).toEqual(secretCfg.env); // full config migrated
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    await persistConfigs(configs, update);
    expect(localStorage.getItem(LS_KEY)).toBeNull();
    expect(storageDump()).not.toContain("ENVSECRET");
  });

  it("keeps the legacy cache when the migration save fails (nothing lost)", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    const { configs } = reconcileConfigs({});
    const update = vi.fn(async () => {
      throw new Error("ipc down");
    });
    await expect(persistConfigs(configs, update)).rejects.toThrow();
    expect(localStorage.getItem(LS_KEY)).not.toBeNull();
  });
});

describe("migrateLegacyMcpCache (app start)", () => {
  const secretCfg: McpServerConfig = {
    name: "gh",
    command: "npx",
    env: { GITHUB_TOKEN: "ghp_ENVSECRET" },
    enabled: true,
  };

  it("drops the legacy cache when settings.json already lists servers", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    await migrateLegacyMcpCache({ mcp_servers: [secretCfg] }, update);
    expect(localStorage.getItem(LS_KEY)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it("migrates the legacy cache disabled into settings.json, then drops it", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    await migrateLegacyMcpCache({}, update);
    expect(update).toHaveBeenCalledTimes(1);
    const saved = update.mock.calls[0][0].mcp_servers ?? [];
    expect(saved.map((c) => [c.name, c.enabled])).toEqual([["gh", false]]);
    expect(localStorage.getItem(LS_KEY)).toBeNull();
  });

  it("keeps everything when settings could not be read", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify([secretCfg]));
    const update = vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
    await migrateLegacyMcpCache(null, update);
    expect(localStorage.getItem(LS_KEY)).not.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("shared server actions", () => {
  const ok = () =>
    vi.fn(async (patch: Partial<AppSettings>) => patch as AppSettings);
  const failing = () =>
    vi.fn(async () => {
      throw new Error("save failed");
    });

  it("startMcpConfig routes remote and local servers", async () => {
    await startMcpConfig({ name: "r", command: "", url: "https://x.example/mcp" });
    expect(api.mcpStartRemoteServer).toHaveBeenCalledWith("r", "https://x.example/mcp");
    await startMcpConfig({ name: "l", command: "node", args: ["s.js"], env: { A: "1" } });
    expect(api.mcpStartServer).toHaveBeenCalledWith(
      "l",
      "node",
      ["s.js"],
      { A: "1" },
      undefined,
    );
  });

  it("a saved server's variables given as files go with its start and save", async () => {
    const saved: McpServerConfig = {
      name: "gh",
      command: "npx",
      args: ["-y", "server-github"],
      env: { GITHUB_TOKEN: "__keychain__", LOG_LEVEL: "__keychain__" },
      env_files: ["GITHUB_TOKEN"],
    };
    await startMcpConfig(saved);
    expect(api.mcpStartServer).toHaveBeenLastCalledWith(
      "gh",
      "npx",
      ["-y", "server-github"],
      saved.env,
      ["GITHUB_TOKEN"],
    );
    const update = ok();
    await persistConfigs([saved], update);
    expect(update).toHaveBeenCalledWith({ mcp_servers: [saved] });
  });

  it("saved env values travel as the Keychain marker on start and save", async () => {
    const saved: McpServerConfig = {
      name: "gh",
      command: "npx",
      args: ["-y", "server-github"],
      env: { GITHUB_TOKEN: "__keychain__" },
    };
    await startMcpConfig(saved);
    expect(api.mcpStartServer).toHaveBeenCalledWith(
      "gh",
      "npx",
      ["-y", "server-github"],
      { GITHUB_TOKEN: "__keychain__" },
      undefined,
    );
    const update = ok();
    await persistConfigs([saved], update);
    expect(update).toHaveBeenCalledWith({ mcp_servers: [saved] });
  });

  it("startMcpConfig refuses a placeholder", async () => {
    await expect(
      startMcpConfig({ name: "p", command: "", placeholder: true }),
    ).rejects.toThrow(/still loading/);
    expect(api.mcpStartServer).not.toHaveBeenCalled();
  });

  it("removeMcpConfig saves first, then stops and deletes credentials", async () => {
    const next = await removeMcpConfig([SRV("a"), SRV("b")], "a", ok());
    expect(next.map((c) => c.name)).toEqual(["b"]);
    expect(api.mcpRemoveServer).toHaveBeenCalledWith("a");
  });

  it("removeMcpConfig changes nothing when the save fails", async () => {
    await expect(removeMcpConfig([SRV("a")], "a", failing())).rejects.toThrow(
      "save failed",
    );
    expect(api.mcpRemoveServer).not.toHaveBeenCalled();
  });

  it("disabling a server stops it; enabling does not start it", async () => {
    const off = await setMcpEnabled([SRV("a")], "a", false, ok());
    expect(off[0].enabled).toBe(false);
    expect(api.mcpStopServer).toHaveBeenCalledWith("a");
    vi.clearAllMocks();
    const on = await setMcpEnabled(off, "a", true, ok());
    expect(on[0].enabled).toBe(true);
    expect(api.mcpStopServer).not.toHaveBeenCalled();
    expect(api.mcpStartServer).not.toHaveBeenCalled();
  });

  it("a disable that cannot be saved leaves the server running", async () => {
    await expect(setMcpEnabled([SRV("a")], "a", false, failing())).rejects.toThrow();
    expect(api.mcpStopServer).not.toHaveBeenCalled();
  });

  it("saveStartedConfig removes the started server when the save fails", async () => {
    await expect(
      saveStartedConfig([], SRV("new"), failing()),
    ).rejects.toThrow("save failed");
    expect(api.mcpRemoveServer).toHaveBeenCalledWith("new");
    // A saved server that failed to re-save keeps its row and credentials.
    vi.clearAllMocks();
    await expect(
      saveStartedConfig([SRV("old")], SRV("old"), failing()),
    ).rejects.toThrow();
    expect(api.mcpRemoveServer).not.toHaveBeenCalled();
    expect(api.mcpStopServer).toHaveBeenCalledWith("old");
    const saved = await saveStartedConfig([SRV("a")], SRV("b"), ok());
    expect(saved.map((c) => c.name)).toEqual(["a", "b"]);
  });
});

describe("normalizeServerName", () => {
  it("keeps valid names and makes others addressable", () => {
    expect(normalizeServerName("filesystem")).toBe("filesystem");
    expect(normalizeServerName("my_server")).toBe("my_server");
    expect(normalizeServerName("a__b")).toBe("a_b");
    expect(normalizeServerName("_x_")).toBe("x");
    expect(normalizeServerName("io.github/x")).toBe("io-github-x");
    expect(normalizeServerName("")).toBe("server");
    expect(normalizeServerName("a".repeat(80))).toHaveLength(64);
  });
});

describe("variables in a local server's environment", () => {
  it("reads the names typed for files, each once", () => {
    expect(parseFileVariables(" API_KEY, TOKEN  API_KEY,,")).toEqual([
      "API_KEY",
      "TOKEN",
    ]);
    expect(parseFileVariables("")).toEqual([]);
  });

  it("names every variable still in the environment, not those given as files", () => {
    const cfg: McpServerConfig = {
      name: "gh",
      command: "npx",
      env: { Z_TOKEN: "__keychain__", A_URL: "__keychain__", KEY: "__keychain__" },
      env_files: ["KEY"],
    };
    expect(variablesInEnvironment(cfg)).toEqual(["A_URL", "Z_TOKEN"]);
    expect(variablesInEnvironment({ ...cfg, env_files: undefined })).toEqual([
      "A_URL",
      "KEY",
      "Z_TOKEN",
    ]);
    expect(variablesInEnvironment({ name: "r", command: "", url: "https://x.example/mcp" })).toEqual([]);
    expect(variablesInEnvironment({ name: "n", command: "node" })).toEqual([]);
    expect(environmentNote(["A_URL", "Z_TOKEN"])).toMatch(
      /any program you run, approved agent commands included, can read A_URL, Z_TOKEN/,
    );
  });

  it("a name typed in another letter case means the variable it matches", () => {
    const cfg: McpServerConfig = {
      name: "gh",
      command: "npx",
      env: {
        npm_config_token: "__keychain__",
        API_TOKEN: "__keychain__",
        LOG_LEVEL: "__keychain__",
      },
      env_files: ["NPM_CONFIG_TOKEN", " api_token "],
    };
    expect(variablesInEnvironment(cfg)).toEqual(["LOG_LEVEL"]);
    const keys = Object.keys(cfg.env ?? {});
    expect(fileVariableKey(keys, "NPM_CONFIG_TOKEN")).toBe("npm_config_token");
    expect(fileVariableKey(keys, "Api_Token")).toBe("API_TOKEN");
    expect(fileVariableKey(keys, "MISSING")).toBeNull();
  });

  it("a name that could mean two variables moves neither", () => {
    // Two spellings of one npm setting: npm reads both, so neither is picked.
    const npm = ["npm_config_token", "NPM_CONFIG_TOKEN", "OTHER"];
    for (const name of ["npm_config_token", "NPM_CONFIG_TOKEN", "Npm_Config_Token"]) {
      expect(fileVariableKey(npm, name), name).toBeNull();
    }
    expect(
      variablesInEnvironment({
        name: "n",
        command: "npx",
        env: { npm_config_token: "__keychain__", NPM_CONFIG_TOKEN: "__keychain__" },
        env_files: ["npm_config_token"],
      }),
    ).toEqual(["NPM_CONFIG_TOKEN", "npm_config_token"]);
    // Two variables of another program: only the exact spelling is meant.
    const two = ["API_TOKEN", "api_token"];
    expect(fileVariableKey(two, "api_token")).toBe("api_token");
    expect(fileVariableKey(two, "API_TOKEN")).toBe("API_TOKEN");
    expect(fileVariableKey(two, "Api_Token")).toBeNull();
  });
});
