import { test, expect } from "./fixtures";
import { TestApiClient } from "../fixtures";
import pg from "pg";
import { randomUUID } from "node:crypto";
import {
  createColumns,
  readColumns,
  writeColumns,
} from "../../packages/core/documents/columns";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
} from "../../packages/core/documents/source";
test("a viewer translates formatted column text; only the requester can retrieve it and revocation hides the result", async ({
  desktop,
}, info) => {
  const { page: viewer, api, slug } = desktop;
  test.setTimeout(180000);
  const reader = new TestApiClient();
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  let agentId = "",
    runtimeId = "";
  try {
    const identity = await reader.login(
      `translation-viewer-${Date.now()}@multica.ai`,
      "Translation viewer",
    );
    const doc = await api.createIssue("Readonly column translation", {
      kind: "doc",
      description: "initial",
    });
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const owner = (
      await db.query('SELECT id FROM "user" WHERE email=$1', [api.getEmail()])
    ).rows[0].id;
    runtimeId = (
      await db.query(
        `INSERT INTO agent_runtime (workspace_id,name,runtime_mode,provider,status,device_info,metadata,owner_id,last_seen_at,visibility) VALUES ($1,'Readonly translation','cloud','e2e_translation','online','E2E','{}',$2,now(),'public') RETURNING id`,
        [doc.workspace_id, owner],
      )
    ).rows[0].id;
    agentId = (
      await db.query(
        `INSERT INTO agent (workspace_id,name,description,instructions,runtime_mode,runtime_config,runtime_id,visibility,permission_mode,max_concurrent_tasks,owner_id) VALUES ($1,'Viewer translator','','','cloud','{}',$2,'workspace','public_to',1,$3) RETURNING id`,
        [doc.workspace_id, runtimeId, owner],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO agent_invocation_target (agent_id,target_type,target_id) VALUES ($1,'workspace',$2)",
      [agentId, doc.workspace_id],
    );
    const block = randomUUID(),
      raw = createColumns(),
      columns = readColumns(raw);
    const nested =
      documentSourceHeader +
      "\n\n" +
      documentBlock(block, "Before 😀 **你好** after");
    const payload = writeColumns(
      raw,
      columns.columns.map((column, i) =>
        i ? column : { ...column, body: nested },
      ),
    );
    const body =
      documentSourceHeader +
      "\n\n" +
      documentBlock(columns.id, documentFence("multica-columns", payload));
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const commit = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: randomUUID(),
        base_version: base.version,
        expected_document_revision: base.document_revision,
        body,
        document_format: 1,
      },
    );
    expect(commit.status).toBe(200);
    expect(
      (
        await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
          scope: "private",
          scope_role: "view",
          expected_revision: 1,
          collaborators: [{ user_id: identity.user.id, role: "view" }],
        })
      ).status,
    ).toBe(200);
    await viewer.evaluate((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const errors: string[] = [];
    viewer.on("pageerror", (e) => errors.push(e.message));
    await viewer.reload();
    await expect(
      viewer.getByRole("button", { name: "New Issue", exact: true }).first(),
    ).toBeVisible();
    await desktop.openDocument(doc.id);
    const text = viewer
      .locator("[data-document-reading-content] strong")
      .filter({ hasText: "你好" });
    await expect(text).toBeVisible({ timeout: 60000 });
    await expect(
      viewer.locator('[data-document-body] [contenteditable="true"]'),
    ).toHaveCount(0);
    await text.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await viewer.getByLabel("Agent", { exact: true }).selectOption(agentId);
    await viewer.getByLabel("Target language code").fill("en");
    const created = viewer.waitForResponse(
      (r) =>
        r.url().endsWith(`/documents/${doc.id}/translations`) &&
        r.request().method() === "POST",
    );
    await viewer
      .getByRole("button", { name: "Translate selection", exact: true })
      .click();
    const response = await created;
    expect(response.status()).toBe(201);
    const task = (await response.json()).task_id;
    const taskContext = (
      await db.query("SELECT context FROM agent_task_queue WHERE id=$1", [task])
    ).rows[0].context;
    expect(taskContext).toMatchObject({
      quote: "你好",
      block_id: block,
      target_language: "en",
    });
    expect(JSON.stringify(taskContext)).not.toContain("Before");
    await db.query(
      `UPDATE agent_task_queue SET status='completed',started_at=now(),completed_at=now(),result=$2 WHERE id=$1`,
      [task, JSON.stringify({ output: "Hello" })],
    );
    await expect(
      viewer.getByRole("status").filter({ hasText: "Hello" }),
    ).toBeVisible({ timeout: 15000 });
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/translations/${task}`))
        .status,
    ).toBe(404);
    await viewer
      .getByRole("status")
      .filter({ hasText: "Hello" })
      .evaluate((node) => node.scrollIntoView({ block: "center" }));
    await viewer.screenshot({
      path: info.outputPath("desktop-translation-viewer.png"),
    });
    expect(
      (
        await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
          scope: "private",
          scope_role: "view",
          expected_revision: 2,
          collaborators: [],
        })
      ).status,
    ).toBe(200);
    await expect(
      viewer.getByRole("status").filter({ hasText: "Hello" }),
    ).toHaveCount(0, { timeout: 15000 });
    expect(
      (
        await reader.cortexRequest(
          `/api/documents/${doc.id}/translations/${task}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe(body);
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
    await reader.cleanup();
    if (agentId) {
      await db.query("DELETE FROM agent_task_queue WHERE agent_id=$1", [
        agentId,
      ]);
      await db.query("DELETE FROM agent_invocation_target WHERE agent_id=$1", [
        agentId,
      ]);
      await db.query("DELETE FROM agent WHERE id=$1", [agentId]);
    }
    if (runtimeId)
      await db.query("DELETE FROM agent_runtime WHERE id=$1", [runtimeId]);
    await db.end();
  }
});
