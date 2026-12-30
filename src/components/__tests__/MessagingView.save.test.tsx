/** Setting up a messaging channel: finding it, saving it, switching it on. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const m = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  update: vi.fn(),
  api: {
    messagingHasToken: vi.fn(),
    messagingStatus: vi.fn(),
    messagingSetToken: vi.fn(),
    messagingValidate: vi.fn(),
    messagingStart: vi.fn(),
    openExternal: vi.fn(),
  },
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettings: () => m.settings,
  useUpdateSettings: () => m.update,
}));
vi.mock("../../lib/tauri-api", () => ({ api: m.api }));

import { MessagingView } from "../MessagingView";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
const byId = <T extends HTMLElement = HTMLInputElement>(id: string) =>
  box.querySelector<T>(`[data-testid="${id}"]`)!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const pick = (id: string) => click(byId(`msg-chan-${id}`));
const draw = () => act(async () => root.render(<MessagingView />));
const pills = () =>
  [...box.querySelectorAll(".msg-pill")].map((p) => p.textContent);
const answer = () => box.querySelector(".msg-validate")?.textContent ?? "";
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const status = (channel: string, over = {}) => ({
  channel,
  running: true,
  bot_username: "frogbot",
  messages_accepted: 0,
  messages_blocked: 0,
  last_error: null,
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  m.settings = { messaging: {} };
  m.update.mockResolvedValue({});
  m.api.messagingHasToken.mockResolvedValue(true);
  m.api.messagingStatus.mockResolvedValue([]);
  m.api.messagingValidate.mockResolvedValue("frogbot");
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
});

describe("MessagingView channels", () => {
  it("finds a channel by name and says which are not there yet", async () => {
    await draw();
    await type(box.querySelector<HTMLInputElement>(".msg-search")!, " SIG ");
    expect(
      [...box.querySelectorAll(".msg-chan-name")].map((n) => n.textContent),
    ).toEqual(["Signal"]);
    await pick("signal");
    expect(box.querySelector(".msg-soon")!.textContent).toContain(
      "Signal isn't wired up yet",
    );
    expect(byId("messaging-save")).toBeNull();
  });

  it("opens the setup guide and marks a beta channel", async () => {
    await draw();
    expect(box.querySelector(".msg-beta-note")).toBeNull();
    await click(box.querySelector(".msg-link")!);
    expect(m.api.openExternal).toHaveBeenCalledWith(
      "https://core.telegram.org/bots#how-do-i-create-a-bot",
    );
    await pick("discord");
    expect(box.querySelector(".msg-beta-note")!.textContent).toContain(
      "live Discord server",
    );
  });

  it("shows how the gateway is doing, asked every three seconds", async () => {
    vi.useFakeTimers();
    await draw();
    expect(pills()).toEqual(["Disabled", "Needs setup", "Gateway stopped"]);
    m.api.messagingStatus.mockResolvedValue([
      status("telegram", {
        messages_accepted: 2,
        messages_blocked: 1,
        last_error: "timed out",
      }),
    ]);
    m.settings = {
      messaging: { telegram: { enabled: true, allowed_user_ids: ["1"] } },
    };
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    await draw();
    expect(pills()).toEqual([
      "Enabled",
      "Ready",
      "Gateway running · frogbot",
      "2 ok / 1 blocked",
      "timed out",
    ]);
    expect(byId("msg-chan-telegram").querySelector(".msg-dot.on")).not.toBeNull();
    expect(byId("msg-chan-matrix").querySelector(".msg-dot.on")).toBeNull();
    const asked = m.api.messagingStatus.mock.calls.length;
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(9000);
    expect(m.api.messagingStatus).toHaveBeenCalledTimes(asked);
    root = createRoot(box);
  });

  it("an email channel is not ready without its trusted server", async () => {
    m.settings = { messaging: { email: { allowed_user_ids: ["a@b.c"] } } };
    await draw();
    await pick("email");
    expect(pills()[1]).toBe("Needs setup");
    m.settings = {
      messaging: {
        email: { allowed_user_ids: ["a@b.c"], auth_serv_id: "mx.b.c" },
      },
    };
    await draw();
    expect(pills()[1]).toBe("Ready");
  });
});

describe("MessagingView saved secret", () => {
  const secret = () => ({
    note: box.textContent!.includes("(a secret is saved)"),
    placeholder: byId("messaging-token-input").placeholder,
    pill: pills()[1],
    canEnable: !byId("messaging-enable").disabled,
  });
  const SAVED = {
    note: true,
    placeholder: "•••••••••• (saved)",
    pill: "Ready",
    canEnable: true,
  };
  const NONE = {
    note: false,
    placeholder: "Paste secret",
    pill: "Needs setup",
    canEnable: false,
  };
  beforeEach(() => {
    const one = { allowed_user_ids: ["1"] };
    m.settings = { messaging: { telegram: one, matrix: one } };
  });

  it("is never the one of the channel shown before", async () => {
    await draw();
    expect(secret()).toEqual(SAVED);
    let answer!: (has: boolean) => void;
    m.api.messagingHasToken.mockReturnValueOnce(
      new Promise((r) => (answer = r)),
    );
    await pick("matrix");
    expect(secret()).toEqual(NONE);
    await act(async () => answer(true));
    expect(secret()).toEqual(SAVED);
  });

  it("is not claimed when it could not be looked up", async () => {
    await draw();
    m.api.messagingHasToken.mockRejectedValue("keychain locked");
    await pick("matrix");
    expect(secret()).toEqual(NONE);
    m.api.messagingHasToken.mockResolvedValue(true);
    await pick("telegram");
    expect(secret()).toEqual(SAVED);
    // The same channel, asked again after a settings change.
    m.api.messagingHasToken.mockRejectedValue("keychain locked");
    m.settings = { messaging: { ...(m.settings.messaging as object) } };
    await draw();
    expect(secret()).toEqual(NONE);
  });
});

describe("MessagingView saving", () => {
  it("saves the secret apart from the settings and restarts an enabled channel", async () => {
    m.settings = {
      messaging: {
        telegram: { enabled: true, allowed_user_ids: ["1"] },
        matrix: { homeserver: "https://h" },
      },
    };
    await draw();
    await type(byId("messaging-token-input"), " made-up ");
    await type(byId("messaging-allowed-input"), "1, 2  3,");
    await click(byId("messaging-groups"));
    await click(byId("messaging-save"));
    expect(m.api.messagingSetToken).toHaveBeenCalledWith("telegram", "made-up");
    expect(m.update).toHaveBeenCalledWith({
      messaging: {
        telegram: {
          enabled: true,
          allowed_user_ids: ["1", "2", "3"],
          allow_groups: true,
        },
        matrix: { homeserver: "https://h" },
      },
    });
    expect(m.api.messagingStart).toHaveBeenCalledWith("telegram");
    expect(byId("messaging-token-input").value).toBe("");
    expect(answer()).toBe("✓ frogbot");
  });

  it("does not restart a channel whose secret stayed the same", async () => {
    m.settings = { messaging: { telegram: { enabled: true } } };
    await draw();
    await click(byId("messaging-save"));
    expect(m.api.messagingSetToken).not.toHaveBeenCalled();
    expect(m.api.messagingValidate).toHaveBeenCalledWith("telegram");
    expect(m.api.messagingStart).not.toHaveBeenCalled();
  });

  it("keeps only a port that is a number", async () => {
    m.settings = { messaging: { email: { smtp_port: 465 } } };
    await draw();
    await pick("email");
    expect(byId("messaging-field-smtp_port").value).toBe("465");
    await type(byId("messaging-field-imap_port"), "993");
    await type(byId("messaging-field-smtp_port"), "abc");
    await type(byId("messaging-field-imap_host"), " imap.b.c ");
    await click(byId("messaging-save"));
    const saved = m.update.mock.calls[0][0].messaging.email;
    expect(saved.imap_port).toBe(993);
    expect(saved).not.toHaveProperty("smtp_port");
    expect(saved).not.toHaveProperty("allow_groups");
    expect(saved.imap_host).toBe("imap.b.c");
  });

  it("says why it failed, only on the channel it was for", async () => {
    let fail!: (why: string) => void;
    m.api.messagingValidate.mockReturnValue(
      new Promise((_, reject) => (fail = reject)),
    );
    await draw();
    await click(byId("messaging-save"));
    expect(byId("messaging-save").textContent).toBe("Saving…");
    await pick("matrix");
    await type(byId("messaging-token-input"), "typed");
    await act(async () => fail("bad token"));
    expect(answer()).toBe("");
    expect(byId("messaging-token-input").value).toBe("typed");
    await pick("telegram");
    expect(byId("messaging-token-input").value).toBe("");
    m.update.mockRejectedValueOnce("read-only");
    await click(byId("messaging-save"));
    expect(answer()).toBe("✗ read-only");
  });
});

describe("MessagingView switch", () => {
  it("needs a secret and a sender, and saves what was typed", async () => {
    await draw();
    expect(byId("messaging-enable").disabled).toBe(true);
    await type(byId("messaging-allowed-input"), "7");
    expect(byId("messaging-enable").disabled).toBe(false);
    await click(byId("messaging-enable"));
    expect(m.update).toHaveBeenCalledWith({
      messaging: {
        telegram: { allowed_user_ids: ["7"], allow_groups: false, enabled: true },
      },
    });
    m.update.mockRejectedValueOnce("incomplete");
    await click(byId("messaging-enable"));
    expect(answer()).toBe("✗ incomplete");
  });

  it("stays off while no secret is saved", async () => {
    m.api.messagingHasToken.mockResolvedValue(false);
    await draw();
    await type(byId("messaging-allowed-input"), "7");
    expect(byId("messaging-enable").disabled).toBe(true);
    expect(byId("messaging-token-input").placeholder).toBe("Paste secret");
  });
});
