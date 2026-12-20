import { beforeEach, describe, expect, it, vi } from "vitest";

// Updates go through the app's own commands, which use the configured proxy.
const mocks = vi.hoisted(() => ({
  appUpdateCheck: vi.fn(),
  appUpdateInstall: vi.fn(async () => undefined),
  relaunch: vi.fn(async () => undefined),
}));
vi.mock("../tauri-api", () => ({
  api: {
    appUpdateCheck: mocks.appUpdateCheck,
    appUpdateInstall: mocks.appUpdateInstall,
  },
}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("../diagnostics", () => ({ logDiag: vi.fn() }));

import { checkForUpdate } from "../updater";

describe("checkForUpdate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("installs exactly the version it found, then relaunches", async () => {
    mocks.appUpdateCheck.mockResolvedValue({ version: "9.9.9" });
    const update = await checkForUpdate();
    expect(update?.version).toBe("9.9.9");
    await update!.install();
    expect(mocks.appUpdateInstall).toHaveBeenCalledWith("9.9.9");
    expect(mocks.relaunch).toHaveBeenCalled();
  });

  it("reports up to date as null and a failed check as an error", async () => {
    mocks.appUpdateCheck.mockResolvedValue(null);
    expect(await checkForUpdate()).toBeNull();
    mocks.appUpdateCheck.mockRejectedValue(new Error("the proxy is not answering"));
    await expect(checkForUpdate()).rejects.toThrow(/proxy/);
  });
});
