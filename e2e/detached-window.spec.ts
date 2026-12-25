import { expect, test } from "./fixtures/tauri-mock";

test.use({
  tauriHandlers: {
    list_conversations: () => [
      {
        id: 7,
        title: "Frog facts",
        created_at: 1,
        updated_at: 1,
        model: null,
        pinned: false,
        tags: null,
        parent_conv_id: null,
      },
    ],
  },
});

test("a chat opened in its own window shows the chat, the model list and the composer", async ({
  page,
}) => {
  await page.goto("/detached.html?conversation_id=7");
  await expect(page.getByTestId("detached-ready")).toBeVisible();
  await expect(page.getByTitle("Frog facts")).toBeVisible();
  await expect(page.locator("[data-shortcut='focus-model']")).toBeVisible();
  await expect(page.getByTestId("chat-input")).toBeVisible();
});

test("the quick prompt window shows its field", async ({ page }) => {
  await page.goto("/quick.html");
  await expect(page.locator(".quick-input")).toBeVisible();
});
