import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * Channel fields are shown under the heading that matches whether the channel
 * needs them: the email aliases field is optional, the trusted server is not.
 */

const stored = vi.hoisted(() => ({
  settings: { messaging: { email: { auth_serv_id: "mx.example.net" } } },
  update: async () => ({}),
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettings: () => stored.settings,
  useUpdateSettings: () => stored.update,
}));
vi.mock("../../lib/tauri-api", () => ({
  api: {
    messagingHasToken: vi.fn(async () => true),
    messagingStatus: vi.fn(async () => []),
    messagingSetToken: vi.fn(async () => undefined),
    messagingValidate: vi.fn(async () => "bot"),
    messagingStart: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
  },
}));

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { MessagingView } from "../MessagingView";

describe("MessagingView field headings", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  /** Section heading each field name appears under, in page order. */
  async function headingsOfFields(channel: string): Promise<Record<string, string>> {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<MessagingView />);
    });
    await act(async () => {
      (container.querySelector(`[data-testid="msg-chan-${channel}"]`) as HTMLButtonElement).click();
    });
    const out: Record<string, string> = {};
    let heading = "";
    for (const el of container.querySelectorAll(".msg-section, .msg-field-name")) {
      if (el.classList.contains("msg-section")) heading = el.textContent ?? "";
      else out[el.textContent ?? ""] = heading;
    }
    return out;
  }

  it("lists the email aliases field as optional and the rest as required", async () => {
    const at = await headingsOfFields("email");
    expect(at["Also addressed as"]).toBe("Optional");
    expect(at["Trusted mail server"]).toBe("Required");
    expect(at["Email address"]).toBe("Required");
    expect(container.querySelector('[data-testid="messaging-field-also_addressed_as"]')).not.toBeNull();
  });

  it("shows no optional heading for a channel without optional fields", async () => {
    const at = await headingsOfFields("matrix");
    expect(at["Homeserver URL"]).toBe("Required");
    expect(Object.values(at)).not.toContain("Optional");
  });
});

describe("MessagingView settings refresh", () => {
  it("keeps the typed secret and drafts, and lets an enabled channel be switched off", async () => {
    const before = stored.settings;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<MessagingView />));
    const type = async (testid: string, value: string) => {
      const el = container.querySelector<HTMLInputElement>(
        `[data-testid="${testid}"]`,
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return el;
    };
    await type("messaging-token-input", "test-secret");
    await type("messaging-allowed-input", "123");
    // Another settings write hands back a new blob.
    stored.settings = { messaging: { email: { auth_serv_id: "mx.example.net" } } };
    await act(async () => root.render(<MessagingView />));
    const value = (testid: string) =>
      container.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`)!.value;
    expect(value("messaging-token-input")).toBe("test-secret");
    expect(value("messaging-allowed-input")).toBe("123");

    stored.settings = {
      messaging: { telegram: { enabled: true } },
    } as unknown as typeof before;
    await act(async () => root.render(<MessagingView />));
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="messaging-enable"]')!
        .disabled,
    ).toBe(false);
    act(() => root.unmount());
    container.remove();
    stored.settings = before;
  });
});
