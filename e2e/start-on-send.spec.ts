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
  },
});

// The composer promises "the model starts on send".
test("a message sent while the model is stopped starts it and is not lost", async ({
  page,
}) => {
  await page.goto("/");
  // Answers later, as the real command does.
  await setMockHandler(
    page,
    "start_server",
    () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              running: true,
              ready: true,
              model: "mock-model",
              backend: "ollama",
              host: "127.0.0.1",
              port: 11434,
              last_error: null,
            }),
          50,
        ),
      ),
  );
  await page.route("**/api/chat", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          message: { role: "assistant", content: "Started." },
          done: false,
        }) +
        "\n" +
        JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
        }) +
        "\n",
    }),
  );

  await page
    .locator("[data-shortcut='focus-model']")
    .selectOption("ollama:mock-model");
  const composer = page.getByPlaceholder(/the model starts on send/);
  await composer.fill("hello there");
  await composer.press("Enter");

  await expect(page.getByTestId("message-user").first()).toContainText(
    "hello there",
  );
  await expect(page.getByTestId("message-assistant").first()).toContainText(
    "Started.",
  );
  await expect(page.getByText("Start a model first")).toHaveCount(0);
  expect(
    (await tauriInvocations(page)).some((i) => i.cmd === "start_server"),
  ).toBe(true);
});
