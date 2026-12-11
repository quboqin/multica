import { test, expect } from "./fixtures";
import type { ElectronApplication, Page } from "@playwright/test";
import pg from "pg";

async function openPath(app: ElectronApplication, path: string) {
  await app.evaluate(({ BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0].webContents.send("workspace:open-path", { path, navigate: true });
  }, path);
}

test("desktop live collection refresh preserves the dirty draft and original CAS value", async ({ desktop }, info) => {
 const { page, api, slug } = desktop;
    const collection = await api.createCollection(
      `Focused record ${Date.now()}`,
    );
    const field = (
      await api.cortexRequest(
        `/api/collections/${collection.id}/fields`,
        "POST",
        { name: "Value", type: "text" },
      )
    ).body;
    const record = (
      await api.cortexRequest(
        `/api/collections/${collection.id}/records`,
        "POST",
        { title: "Find this row" },
      )
    ).body;
    const fieldPath = `/api/collections/${collection.id}/records/${record.id}/fields/${field.id}`;
    expect(
      (await api.cortexRequest(fieldPath, "PUT", { value: "Before" })).status,
    ).toBe(200);
    await openPath(desktop.app, `/${slug}/collections/${collection.id}`);
    await page
      .getByRole("textbox", { name: "Search records", exact: true })
      .fill("Find this row");
    const cell = page.getByRole("button", {
      name: "Value: Find this row",
      exact: true,
    });
    await expect(cell).toContainText("Before");
    await cell.click();
    const input = page.getByPlaceholder("Enter value…");
    await expect(input).toHaveValue("Before");
    await input.fill("Local draft");
    // Another writer renames the row out of the search and changes the cell.
    expect(
      (
        await api.cortexRequest(
          `/api/collections/${collection.id}/records/${record.id}`,
          "PUT",
          { title: "Moved outside filter", title_base: "Find this row" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api.cortexRequest(fieldPath, "PUT", {
          value: "Remote value",
          expected_value: "Before",
        })
      ).status,
    ).toBe(200);
    const conflict = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().endsWith(fieldPath),
    );
    await expect(input).toHaveValue("Local draft");
    await input.press("Enter");
    const conflicted = await conflict;
    expect(conflicted.status()).toBe(409);
    expect(conflicted.request().postDataJSON()).toMatchObject({
      value: "Local draft", expected_value: "Before",
    });
    await expect(
      page.getByText("Current value: Remote value", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Current value: Remote value", { exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("collection-live-conflict.png"), fullPage: true, animations: "disabled" });
    const retry = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().endsWith(fieldPath),
    );
    await page
      .getByRole("button", { name: "Use mine: Local draft", exact: true })
      .click();
    expect((await retry).status()).toBe(200);
    const current = (
      await api.cortexRequest(
        `/api/collections/${collection.id}/records?record_id=${record.id}`,
      )
    ).body.records[0];
    expect(current.fields[field.id]).toBe("Local draft");
});

async function readingPosition(page: Page, commentId?: string) {
  return page.evaluate((id) => {
    const container = document.querySelector<HTMLElement>('[data-tab-scroll-root^="main:"]');
    if (!container) return null;
    const c = container.getBoundingClientRect();
    const comment = id
      ? container.querySelector<HTMLElement>(`#comment-${id}`)
      : document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)?.closest<HTMLElement>('[id^="comment-"]');
    if (!comment || !container.contains(comment)) return null;
    const e = comment.getBoundingClientRect();
    return {
      id: comment.id.slice("comment-".length),
      offset: e.top - c.top,
      visible: e.bottom > c.top && e.top < c.bottom,
      mounted: comment.dataset.virtualThreadMounted !== "false",
    };
  }, commentId);
}

test("desktop repeats explicit notification landing across tasks during live replies", async ({ desktop }, info) => {
 const { page, api, slug } = desktop;
    const title = "Inbox landing during realtime updates";
    const body = (lines: number) => Array.from({ length: lines }, (_, j) => `Line ${j}. ${"Agent reply text that wraps. ".repeat(4)}`).join("\n\n");
    const issue = await api.createIssue(title, { description: body(8) });
    // The shape of a busy agent issue: two threads of nested member/agent
    // exchanges, the notification on the newest agent reply.
    const first = await api.createComment(issue.id, "First thread root");
    let parent = first;
    for (let i = 0; i < 4; i++) parent = await api.createComment(issue.id, i % 2 ? "Follow-up" : body(20), parent.id);
    const second = await api.createComment(issue.id, "Second thread root");
    let targetId = "";
    for (let i = 0; i < 7; i++) {
      const ask = await api.createComment(issue.id, `Member ask ${i}`, second.id);
      targetId = (await api.createComment(issue.id, body(5 + (i % 4) * 5), ask.id)).id;
    }
    const other = await api.createIssue("Another notification", { description: "Short." });
    await api.seedCommentNotification(other.id, (await api.createComment(other.id, "Other comment")).id, "Another notification");
    await api.seedCommentNotification(issue.id, targetId, title);
    // Reload after direct SQL fixture writes, which do not emit live events.
    await page.reload();

    await openPath(desktop.app, `/${slug}/inbox`);
    // A realtime comment re-renders the timeline mid-landing. Before MUL-9068
    // that cancelled the alignment for good, or aligned a replaced row that
    // measured as zero and scrolled the detail back to the top.
    for (const delay of [0, 120, 240, 360]) {
      await page.getByText(title, { exact: true }).first().click();
      await page.locator(`[data-tab-scroll-root="main:${issue.id}"]`).waitFor();
      await page.waitForTimeout(delay);
      await api.createComment(issue.id, `Arrived after ${delay}ms`, first.id);
      let stable = 0;
      await expect.poll(async () => {
        const p = await readingPosition(page, targetId);
        stable = p?.mounted && p.visible ? stable + 1 : 0;
        return stable;
      }, { message: `landing after a ${delay}ms update`, timeout: 10_000, intervals: [200] }).toBeGreaterThanOrEqual(5);
      if (delay === 120) {
        await page.screenshot({ path: info.outputPath("replayed-notification.png"), animations: "disabled" });
      }
      await page.getByText("Another notification", { exact: true }).first().click();
      await expect(page.locator(`[data-tab-scroll-root="main:${other.id}"]`)).toBeVisible();
      await expect(page.getByText("Other comment")).toBeVisible();
    }
});

test("desktop Inbox keeps a failed deletion for retry and preserves the issue", async ({ desktop }, info) => {
  const { page, api, slug } = desktop;
  const issue = await api.createIssue("Desktop retained task");
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  try {
    const inserted = await db.query(
      `INSERT INTO inbox_item (workspace_id, recipient_type, recipient_id, issue_id, type, title)
       SELECT $1, 'member', id, $2, 'task_failed', 'Desktop failed notification'
       FROM "user" WHERE email=$3 RETURNING id`,
      [issue.workspace_id, issue.id, api.getEmail()],
    );
    const id = inserted.rows[0].id as string;
    // Direct SQL fixture insertion does not emit a live inbox event.
    await page.reload();
    await openPath(desktop.app, `/${slug}/inbox`);
    const row = page.locator('[data-inbox-row]').filter({ hasText: "Desktop failed notification" });
    await expect(row).toBeVisible();
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Delete notification?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toBeVisible();
    expect((await db.query("SELECT id FROM inbox_item WHERE id=$1", [id])).rowCount).toBe(1);
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const route = `**/api/inbox/${id}`;
    await page.route(route, async (request) => {
      if (request.request().method() === "DELETE") await request.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Fixture failure" }) });
      else await request.continue();
    });
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Failed to delete notification");
    await expect(row).toBeVisible();
    await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("desktop-inbox-retry.png") });
    await page.unroute(route);
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(row).toHaveCount(0);
    expect((await db.query("SELECT id FROM inbox_item WHERE id=$1", [id])).rowCount).toBe(0);
    expect((await api.cortexRequest(`/api/issues/${issue.id}`)).status).toBe(200);
    await page.reload();
    await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    await db.end();
  }
});
