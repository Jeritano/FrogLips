import { test, expect, setMockHandler, tauriInvocations } from "./fixtures/tauri-mock";

/**
 * In a real browser, the approval window opens at the top of the request with
 * Deny focused, and Allow stays inactive until the person scrolls the request
 * to its end. Opening the window must not scroll it by itself.
 */

// One long word, too: nothing in the request may make the body wider than it is.
const LONG_COMMAND = `${"echo step\n".repeat(60)}echo ${"wide".repeat(120)}\necho last-step\n`;

test("approval opens at the top and Allow waits for the person to scroll", async ({ page }) => {
  let turn = 0;
  await page.route("**/api/chat", async (route) => {
    turn += 1;
    const body =
      turn === 1
        ? [
            JSON.stringify({
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  { function: { name: "run_shell", arguments: { command: LONG_COMMAND } } },
                ],
              },
            }),
            JSON.stringify({ done: true }),
            "",
          ].join("\n")
        : [
            JSON.stringify({ message: { role: "assistant", content: "Stopped." } }),
            JSON.stringify({ done: true }),
            "",
          ].join("\n");
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
      body,
    });
  });

  await page.goto("/");
  await expect(page.getByTestId("app-ready")).toBeVisible();
  // A routine command: the window offers per-run choices at the end of its body.
  await setMockHandler(page, "agent_classify_shell", () => "normal");
  await setMockHandler(page, "agent_run_shell", () => ({ ok: true, stdout: "", stderr: "", code: 0 }));

  await page.getByTestId("agent-toggle").click();
  await page.getByTestId("chat-input").fill("run the steps");
  await page.getByTestId("send-btn").click();

  const modal = page.getByTestId("agent-confirm-modal");
  await expect(modal).toBeVisible({ timeout: 8000 });
  const body = modal.locator(".agent-confirm-body");
  const allow = page.getByTestId("agent-confirm-allow");
  const deny = page.getByTestId("agent-confirm-deny");

  // Well past the short delay, with no input from the person.
  await page.waitForTimeout(1500);
  const opened = await body.evaluate((el) => ({
    top: el.scrollTop,
    overflows: el.scrollHeight > el.clientHeight + 4,
    sideways: getComputedStyle(el).overflowX,
  }));
  expect(opened.overflows).toBe(true);
  expect(opened.top).toBe(0);
  expect(opened.sideways).toBe("hidden");
  await expect(deny).toBeFocused();
  await expect(allow).toBeDisabled();
  await expect(page.getByTestId("agent-confirm-hold")).toContainText("Scroll to the end");

  // The person scrolls the request to its end.
  await body.hover();
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 300);
  await expect(allow).toBeEnabled();

  await deny.click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText("Stopped.")).toBeVisible({ timeout: 8000 });
  const invs = await tauriInvocations(page);
  expect(invs.some((i) => i.cmd === "agent_run_shell")).toBe(false);
});
