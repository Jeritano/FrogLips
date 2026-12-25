import {
  expect,
  setMockHandler,
  test,
  tauriInvocations,
} from "./fixtures/tauri-mock";

test.use({
  tauriHandlers: {
    server_status: () => ({
      running: false,
      ready: false,
      model: null,
      backend: null,
      host: "127.0.0.1",
      port: 11434,
      last_error: null,
    }),
    settings_get: () => ({
      setup_complete: true,
      last_model: "work",
      last_backend: "custom",
      custom_backends: [
        {
          id: "work",
          name: "Work server",
          base_url: "http://127.0.0.1:9/v1",
          model: "m",
        },
      ],
    }),
  },
});

test("the picker starts with the last model, and a switch starts the new one", async ({
  page,
}) => {
  await page.goto("/");
  await setMockHandler(page, "start_server", () => ({
    running: true,
    ready: true,
    model: "mock-model",
    backend: "ollama",
    host: "127.0.0.1",
    port: 11434,
    last_error: null,
  }));
  await setMockHandler(page, "stop_server", () => null);
  const picker = page.locator("[data-shortcut='focus-model']");
  await expect(picker).toHaveValue("__custom__:work");

  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.locator(".status-text")).toContainText("Custom");

  await picker.selectOption("ollama:mock-model");
  await expect(page.locator(".status-text")).toContainText("Ollama");
  await expect(picker).toHaveValue("ollama:mock-model");
  expect(
    (await tauriInvocations(page)).some((i) => i.cmd === "start_server"),
  ).toBe(true);
});
