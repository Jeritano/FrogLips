import { test, expect, setMockHandler, tauriInvocations } from "./fixtures/tauri-mock";

// Leaving a page must not stop, hide or orphan what it is doing.

const ndjson = (...objs: object[]) => ({
  status: 200,
  headers: { "content-type": "application/x-ndjson" },
  body: objs.map((o) => JSON.stringify(o)).join("\n") + "\n",
});

test("a chat reply finishes while another page is open", async ({ page }) => {
  await page.route("**/api/tags", (r) => r.fulfill({ status: 500, body: "" }));
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/chat", async (route) => {
    await held;
    await route.fulfill(
      ndjson({ message: { role: "assistant", content: "Finished while away." } }, { done: true }),
    );
  });
  await page.goto("/");
  await page.getByTestId("chat-input").fill("tell me something");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("stop-btn")).toBeVisible();

  await page.getByTestId("view-tab-knowledge").click();
  await expect(page.getByTestId("knowledge-view")).toBeVisible();
  await expect(page.getByTestId("chat-window")).toBeHidden();
  await expect(page.getByTestId("view-tab-chat").locator(".view-nav-dot")).toBeVisible();

  release();
  await expect(page.getByTestId("view-tab-chat").locator(".view-nav-dot")).toHaveCount(0);
  await page.getByTestId("view-tab-chat").click();
  await expect(page.getByText("Finished while away.")).toBeVisible();
  await expect(page.getByTestId("send-btn")).toBeVisible();
});

test("a running reply can still be stopped after coming back", async ({ page }) => {
  await page.route("**/api/tags", (r) => r.fulfill({ status: 500, body: "" }));
  await page.route("**/api/chat", () => new Promise(() => {}));
  await page.goto("/");
  await page.getByTestId("chat-input").fill("a long story");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("stop-btn")).toBeVisible();
  await page.getByTestId("view-tab-messaging").click();
  await page.getByTestId("view-tab-chat").click();
  await page.getByTestId("stop-btn").click();
  await expect(page.getByTestId("send-btn")).toBeVisible();
});

test("a quiet run says it is still working", async ({ page }) => {
  await page.clock.install();
  await page.route("**/api/chat", () => new Promise(() => {}));
  await page.goto("/");
  await page.getByTestId("agent-toggle").click();
  await page.getByTestId("chat-input").fill("create a.txt");
  await page.getByTestId("send-btn").click();
  await expect(page.locator(".agent-thinking-row")).toContainText("Thinking…");
  await page.clock.runFor(31_000);
  await expect(page.locator(".agent-thinking-row")).toContainText("Still working");
});

test("an approval asked for while away shows on the open page", async ({ page }) => {
  let turn = 0;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/chat", async (route) => {
    turn += 1;
    if (turn === 1) {
      await held;
      return route.fulfill(
        ndjson(
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { function: { name: "write_file", arguments: { path: "a.txt", content: "hi" } } },
              ],
            },
          },
          { done: true },
        ),
      );
    }
    return route.fulfill(
      ndjson({ message: { role: "assistant", content: "Okay, not writing." } }, { done: true }),
    );
  });
  await page.goto("/");
  await page.getByTestId("agent-toggle").click();
  await page.getByTestId("chat-input").fill("create a.txt");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("stop-btn")).toBeVisible();
  await page.getByTestId("view-tab-knowledge").click();
  await expect(page.getByTestId("knowledge-view")).toBeVisible();
  release();

  const modal = page.getByTestId("agent-confirm-modal");
  await expect(modal).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("knowledge-view")).toBeVisible();
  await page.getByTestId("agent-confirm-deny").click();
  await expect(modal).toHaveCount(0);
  await page.getByTestId("view-tab-chat").click();
  await expect(page.getByText("Okay, not writing.")).toBeVisible();
  const invs = await tauriInvocations(page);
  expect(invs.some((i) => i.cmd === "agent_write_file")).toBe(false);
});

test("document indexing reports its result after leaving and returning", async ({ page }) => {
  await page.goto("/");
  await setMockHandler(
    page,
    "rag_ingest_folder",
    () =>
      new Promise((r) =>
        setTimeout(
          () =>
            r({ files_indexed: 3, files_seen: 3, chunks_created: 9, total_bytes: 10, duration_ms: 5 }),
          700,
        ),
      ),
  );
  await page.getByTestId("view-tab-knowledge").click();
  await page.getByTestId("rag-name").fill("docs");
  await page.getByTestId("rag-root").fill("/tmp/docs");
  await page.getByTestId("rag-ingest").click();
  await page.getByTestId("view-tab-chat").click();
  await expect(page.getByTestId("chat-window")).toBeVisible();
  await page.waitForTimeout(900);
  await page.getByTestId("view-tab-knowledge").click();
  await expect(page.getByText(/Indexed 'docs': 3\/3 files/)).toBeVisible();
});

test("an open flow is still open after visiting the chat", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("view-tab-workflows").click();
  await page.getByRole("button", { name: "+ New Flow" }).click();
  const back = page.getByTestId("workflow-topbar-slot").getByRole("textbox").first();
  await expect(back).toBeVisible();
  await page.getByTestId("view-tab-chat").click();
  await expect(page.getByTestId("workflow-topbar-slot")).toBeHidden();
  await page.getByTestId("view-tab-workflows").click();
  await expect(back).toBeVisible();
});

test("a pasted file is called out and can be saved", async ({ page }) => {
  await page.route("**/api/tags", (r) => r.fulfill({ status: 500, body: "" }));
  await page.route("**/api/chat", (route) =>
    route.fulfill(
      ndjson(
        {
          message: {
            role: "assistant",
            content: "Here:\n```python\na = 1\nb = 2\nc = 3\nprint(a)\n```",
          },
        },
        { done: true },
      ),
    ),
  );
  await page.goto("/");
  await setMockHandler(page, "plugin:dialog|save", () => "/Users/me/snake.py");
  await setMockHandler(page, "roundtable_save_file", () => null);
  await page.getByTestId("chat-input").fill("create a file called snake.py");
  await page.getByTestId("send-btn").click();
  await expect(page.getByTestId("unsaved-code-bar")).toContainText("Agent mode is off");
  await page.getByTestId("unsaved-code-save").click();
  await expect(page.getByTestId("unsaved-code-bar")).toContainText("Saved to /Users/me/snake.py");
  const saved = (await tauriInvocations(page)).find((i) => i.cmd === "roundtable_save_file");
  expect(saved?.args).toMatchObject({ destPath: "/Users/me/snake.py" });
});
