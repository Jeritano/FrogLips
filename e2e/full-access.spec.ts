import { test, expect, tauriInvocations } from "./fixtures/tauri-mock";

/**
 * Full access is turned on by the person, after reading the risk, and then a
 * job runs without a question; deleting for good still asks. The sizes and
 * thinking levels of the model are chosen beside its name and reach Ollama.
 */
test.use({
  tauriHandlers: {
    settings_get: () =>
      (window as unknown as { saved?: object }).saved ?? {
        theme: "dark",
        memory_mode: "off",
        active_preset_id: "general",
        custom_backends: [],
        mcp_servers: [],
      },
    settings_set: (args) => {
      const w = window as unknown as { saved?: object };
      w.saved = {
        custom_backends: [],
        mcp_servers: [],
        ...w.saved,
        ...(args as { patch: object }).patch,
      };
      return w.saved;
    },
    model_metadata: () => ({
      context_length: 1048576,
      max_context: 1048576,
      vision: true,
      thinks: true,
      thinking_levels: ["low", "medium", "high", "xhigh"],
      thinking_default: "xhigh",
      source: "ollama",
    }),
    agent_classify_shell: () => "normal",
    agent_run_shell: () => ({ stdout: "ok", stderr: "", exit_code: 0 }),
    agent_full_access_stop: (args) =>
      (args as { text: string }).text.startsWith("rm ") ? "delete" : null,
  },
});

test("Full access runs a job without asking, with the size and thinking chosen", async ({
  page,
}) => {
  const sent: { think?: unknown; options?: { num_ctx?: number } }[] = [];
  // The first try at deleting is pointed to the Trash; insisting asks.
  const commands = ["npm test", "rm -rf build", "rm -rf build"];
  await page.route("**/api/chat", async (route) => {
    sent.push(route.request().postDataJSON());
    const command = commands[sent.length - 1];
    const message = command
      ? {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "run_shell", arguments: { command } } }],
        }
      : { role: "assistant", content: "ALL DONE" };
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
      body: `${JSON.stringify({ message })}\n${JSON.stringify({ done: true })}\n`,
    });
  });

  await page.goto("/");
  await expect(page.getByTestId("app-ready")).toBeVisible();
  await page
    .locator('[data-shortcut="focus-model"]')
    .selectOption("ollama:mock-model");
  await page.getByTestId("context-size-select").selectOption("524288");
  await page.getByTestId("thinking-select").selectOption("low");
  await expect(page.getByTestId("context-size-warning")).toBeVisible();

  await page.getByTestId("agent-toggle").click();
  const access = page.getByTestId("agent-access-select");
  await access.selectOption("everywhere");
  await expect(page.getByTestId("agent-access-confirm")).toContainText("The risk:");
  await expect(access).toHaveValue("ask");
  await page.getByTestId("agent-access-confirm-yes").click();
  await expect(access).toHaveValue("everywhere");
  await expect(access).toHaveClass(/agent-access-full/);

  await page.screenshot({ path: "test-results/full-access-header.png" });

  await page.getByTestId("chat-input").fill("build it");
  await page.getByTestId("send-btn").click();

  const modal = page.getByTestId("agent-confirm-modal");
  await expect(modal).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("agent-confirm-full-access")).toBeVisible();
  const ran = () =>
    tauriInvocations(page).then((all) =>
      all
        .filter((i) => i.cmd === "agent_run_shell")
        .map((i) => (i.args as { command: string }).command),
    );
  expect(await ran()).toEqual(["npm test"]);
  await page.getByTestId("agent-confirm-deny").click();
  await expect(page.getByText("ALL DONE")).toBeVisible({ timeout: 8000 });
  expect(await ran()).toEqual(["npm test"]);

  expect(sent[0]).toMatchObject({ think: "low", options: { num_ctx: 524288 } });
});
