import type { Page } from "@playwright/test";
import { test, expect, setMockHandler, tauriInvocations } from "./fixtures/tauri-mock";

/** Click an entry of the open export menu; the save dialog takes the offered name. */
async function exportWith(page: Page, entry: string) {
  await setMockHandler(page, "plugin:dialog|save", () => "/Users/me/chat.md");
  await setMockHandler(page, "roundtable_save_file", () => null);
  await page.getByTestId(entry).click();
  const find = async (cmd: string) => (await tauriInvocations(page)).find((i) => i.cmd === cmd);
  await expect.poll(async () => (await find("roundtable_save_file"))?.cmd).toBeTruthy();
  const dialog = (await find("plugin:dialog|save"))?.args as { options: { defaultPath: string } };
  const saved = (await find("roundtable_save_file"))?.args as { destPath: string; content: string };
  expect(saved.destPath).toBe("/Users/me/chat.md");
  return { filename: dialog.options.defaultPath, body: saved.content };
}

test("Export → Plain Markdown saves a transcript containing both turns", async ({ page }) => {
  // Send + complete one round-trip so the Export button enables.
  // backend=ollama → plain chat uses native /api/chat (NDJSON), not /v1 SSE.
  await page.route("**/api/chat", async (route) => {
    const ndjson =
      ['{"message":{"content":"hi there"},"done":false}', '{"done":true}'].join("\n") + "\n";
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
      body: ndjson,
    });
  });

  await page.goto("/");
  await expect(page.getByTestId("app-ready")).toBeVisible();

  await page.getByTestId("chat-input").fill("hello");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("message-assistant").first()).toContainText("hi there");

  // Open the export dropdown, then click the Plain entry.
  await page.getByTestId("export-btn").click();
  const { filename, body } = await exportWith(page, "export-plain");

  expect(filename).toMatch(/\.md$/);
  expect(filename).not.toMatch(/-detailed\.md$/);
  expect(body).toMatch(/^# /m);
  expect(body).toContain("hello");
  expect(body).toContain("hi there");
  // Plain mode must not contain collapsible tool blocks.
  expect(body).not.toContain("<details>");
});

test("Export → Detailed Markdown uses -detailed filename suffix", async ({ page }) => {
  // backend=ollama → plain chat uses native /api/chat (NDJSON), not /v1 SSE.
  await page.route("**/api/chat", async (route) => {
    const ndjson =
      ['{"message":{"content":"hi there"},"done":false}', '{"done":true}'].join("\n") + "\n";
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
      body: ndjson,
    });
  });

  await page.goto("/");
  await expect(page.getByTestId("app-ready")).toBeVisible();

  await page.getByTestId("chat-input").fill("hello");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("message-assistant").first()).toContainText("hi there");

  await page.getByTestId("export-btn").click();
  const { filename, body } = await exportWith(page, "export-detailed");

  expect(filename).toMatch(/-detailed\.md$/);
  expect(body).toContain("hello");
  expect(body).toContain("hi there");
  // Detailed mode header should reflect the mode.
  expect(body).toContain("Mode: detailed");
});
