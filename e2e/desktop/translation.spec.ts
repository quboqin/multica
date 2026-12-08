import { test, expect } from "./fixtures";
import pg from "pg";

test("desktop translates only selected sentences; cancellation and failure preserve the document", async ({
  desktop,
}, info) => {
  const { page, api } = desktop;
  test.setTimeout(180000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  let agentId = "",
    runtimeId = "";
  try {
    const ws = (await api.getWorkspaces())[0]!;
    const user = (
      await db.query('SELECT id FROM "user" WHERE email=$1', [api.getEmail()])
    ).rows[0].id;
    runtimeId = (
      await db.query(
        `INSERT INTO agent_runtime (workspace_id,name,runtime_mode,provider,status,device_info,metadata,owner_id,last_seen_at) VALUES ($1,'Translation fixture','cloud','e2e_translation','online','E2E','{}',$2,now()) RETURNING id`,
        [ws.id, user],
      )
    ).rows[0].id;
    agentId = (
      await db.query(
        `INSERT INTO agent (workspace_id,name,description,instructions,runtime_mode,runtime_config,runtime_id,visibility,permission_mode,max_concurrent_tasks,owner_id) VALUES ($1,'Fixture translator','','','cloud','{}',$2,'private','private',1,$3) RETURNING id`,
        [ws.id, runtimeId, user],
      )
    ).rows[0].id;
    const selected = "Hello world. Selected second sentence.";
    const text = `Before. ${selected} After.`;
    const doc = await api.createIssue("Selection translation", {
      kind: "doc",
      description: text,
    });
    const original = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    // Reload after direct database fixtures so the agent query sees them.
    await page.reload();
    await desktop.openDocument(doc.id);
    const paragraph = page
      .locator("[data-document-reading-content] .tiptap p")
      .filter({ hasText: "Hello world." });
    await expect(paragraph).toBeVisible({ timeout: 60000 });
    const select = async (start: number, end: number) => {
      await paragraph.evaluate(
        (node, { start, end }) => {
          const text = node.firstChild!;
          const range = document.createRange();
          range.setStart(text, start);
          range.setEnd(text, end);
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
          node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        },
        { start, end },
      );
    };
    await select(
      text.indexOf(selected),
      text.indexOf(selected) + selected.length,
    );
    await page.getByLabel("Agent", { exact: true }).selectOption(agentId);
    await page.getByLabel("Target language code").fill("zh");
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/documents/${doc.id}/translations`) &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Translate selection", exact: true })
      .click();
    const response = await created;
    expect(response.status()).toBe(201);
    const task = (await response.json()).task_id;
    const stored = (
      await db.query("SELECT context FROM agent_task_queue WHERE id=$1", [task])
    ).rows[0].context;
    expect(stored.quote).toBe(selected);
    expect(JSON.stringify(stored)).not.toContain("Before.");
    expect(JSON.stringify(stored)).not.toContain("After.");
    // A deterministic simulated worker result; no installed agent CLI runs.
    await db.query(
      `UPDATE agent_task_queue SET status='completed',started_at=now(),completed_at=now(),result=$2 WHERE id=$1`,
      [task, JSON.stringify({ output: "你好，世界。选中的第二句话。" })],
    );
    await expect(
      page.getByRole("status").filter({ hasText: "你好" }),
    ).toBeVisible({ timeout: 15000 });
    await page
      .getByRole("status")
      .filter({ hasText: "你好" })
      .scrollIntoViewIfNeeded();
    const output = page.getByRole("status").filter({ hasText: "你好" });
    await output.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await expect
      .poll(() =>
        output.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(x, y);
          return !!hit && (hit === node || node.contains(hit));
        }),
      )
      .toBe(true);
    await page.screenshot({ path: info.outputPath("desktop-translation.png") });
    await select(text.indexOf("world"), text.indexOf("world") + 5);
    const second = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/documents/${doc.id}/translations`) &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Translate selection", exact: true })
      .click();
    expect((await second).status()).toBe(201);
    await page
      .getByRole("button", { name: "Cancel translation", exact: true })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: /^Cancelled$/ }),
    ).toBeVisible({ timeout: 15000 });
    const third = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/documents/${doc.id}/translations`) &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Translate selection", exact: true })
      .click();
    const thirdResponse = await third;
    expect(thirdResponse.status()).toBe(201);
    await db.query(
      `UPDATE agent_task_queue SET status='failed',completed_at=now(),error='Simulated provider failure' WHERE id=$1`,
      [(await thirdResponse.json()).task_id],
    );
    await expect(
      page.getByRole("status").filter({ hasText: "Translation failed" }),
    ).toBeVisible({ timeout: 15000 });
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.body).toBe(original.body);
    expect(after.version).toBe(original.version);
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS count FROM comment WHERE issue_id=$1",
          [doc.id],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    if (agentId) {
      await db.query("DELETE FROM agent_task_queue WHERE agent_id=$1", [
        agentId,
      ]);
      await db.query("DELETE FROM agent WHERE id=$1", [agentId]);
    }
    if (runtimeId)
      await db.query("DELETE FROM agent_runtime WHERE id=$1", [runtimeId]);
    await db.end();
  }
});
