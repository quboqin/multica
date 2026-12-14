import { randomUUID } from "node:crypto";
import { expect, type Page, type TestInfo } from "@playwright/test";
import pg from "pg";
import { TestApiClient } from "./fixtures";

export async function checkDocumentGrants(
  api: TestApiClient,
  page: Page,
  slug: string,
  openDocument: (id: string) => Promise<unknown>,
  info: TestInfo,
  simulateFailure: boolean,
) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await withGrantAgents(api, slug, async ({ db, runner, names, ids }) => {
    const body = `Reference only [@AtlasReview](mention://agent/${ids[0]})`;
    const doc = await api.createIssue("Run permissions", { kind: "doc", description: body });
    const content = `/api/documents/${doc.id}/content`;
    const comments = `/api/issues/${doc.id}/comments`;
    const original = (await api.cortexRequest(content)).body;
    expect(original.body).toBe(body);
    expect((await runner.cortexRequest(content)).status).toBe(404);
    const tasks = async () => (await db.query(
      `SELECT t.agent_id,t.status,t.trigger_comment_id,g.permission,g.source_comment_id,c.binding_state
       FROM agent_task_queue t LEFT JOIN document_run_grant g ON g.task_id=t.id AND g.issue_id=t.issue_id AND g.agent_id=t.agent_id
       LEFT JOIN comment_agent_grant c ON c.comment_id=t.trigger_comment_id AND c.agent_id=t.agent_id AND c.bound_task_id=t.id
       WHERE t.issue_id=$1`, [doc.id],
    )).rows;
    expect(await tasks()).toEqual([]);
    await openDocument(doc.id);
    await expect(page.locator("[data-document-body]")).toContainText("Reference only", { timeout: 30000 });
    const shell = page.getByTestId("comment-composer-shell");
    if (await shell.isVisible()) await shell.click();
    const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
    const mention = async (name: string) => {
      await composer.pressSequentially("@" + name);
      await page.locator('[data-kind="mention"]').getByText(name, { exact: true }).click();
    };
    const dialog = page.getByTestId("agent-access-grant-dialog");
    const send = () => composer.press("ControlOrMeta+Enter");
    const firstPreview = page.waitForResponse((res) =>
      res.url().endsWith(comments + "/trigger-preview") && res.request().postData()?.includes(ids[0]) === true,
    );
    await mention(names[0]);
    expect((await firstPreview).status()).toBe(200);
    await expect(page.getByRole("button", { name: /AtlasReview/ }).first()).toBeVisible();
    await send();
    await expect(dialog).toContainText(names[0]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect((await api.cortexRequest(comments)).body).toEqual([]);
    await expect(composer).toContainText(names[0]);
    // Hold the in-flight preview for the new recipient while submitting.
    let entered = false;
    let reject = simulateFailure;
    await page.route("**" + comments + "/trigger-preview", async (route) => {
      if (route.request().postData()?.includes(ids[1])) {
        entered = true;
        await held;
        if (reject) return route.abort("failed");
      }
      await route.continue();
    });
    await composer.press("End");
    await composer.press("Space");
    await mention(names[1]);
    await expect.poll(() => entered).toBe(true);
    await send();
    release();
    if (simulateFailure) {
      await expect(page.getByText("Failed to send comment", { exact: true })).toBeVisible();
      await expect(dialog).toHaveCount(0);
      await expect(composer).toContainText(names[1]);
      expect((await api.cortexRequest(comments)).body).toEqual([]);
      expect(await tasks()).toEqual([]);
      reject = false;
      await send();
    }
    await expect(dialog).toContainText(names[1]);
    await expect(dialog).toContainText(names[0]);
    await dialog.getByRole("group", { name: names[0] }).locator('input[value="view"]').check();
    await dialog.getByRole("group", { name: names[1] }).locator('input[value="none"]').check();
    await page.screenshot({ path: info.outputPath("permissions.png") });
    const posted = page.waitForResponse((r) => r.url().endsWith(comments) && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Allow and send" }).click();
    const response = await posted;
    expect(response.status()).toBe(201);
    const comment = await response.json();
    expect(response.request().postDataJSON().agent_grants).toEqual([{ agent_id: ids[0], permission: "view" }]);
    expect((await api.cortexRequest(comments)).body.map((c: { id: string }) => c.id)).toEqual([comment.id]);
    expect(comment.trigger_outcomes.map((o: { status: string }) => o.status)).toEqual(["queued", "queued"]);
    const queued = await tasks();
    expect(queued).toEqual(expect.arrayContaining([
      { agent_id: ids[0], status: "queued", trigger_comment_id: comment.id, permission: "view", source_comment_id: comment.id, binding_state: "bound" },
      { agent_id: ids[1], status: "queued", trigger_comment_id: comment.id, permission: null, source_comment_id: null, binding_state: null },
    ]));
    expect(queued).toHaveLength(2);
    expect((await runner.cortexRequest(content)).status).toBe(404);
    expect((await api.cortexRequest(content)).body).toMatchObject({ body, version: original.version });
  }).finally(release);
}

export async function withGrantAgents(
  api: TestApiClient,
  slug: string,
  run: (fixture: { db: pg.Client; runner: TestApiClient; names: string[]; ids: string[] }) => Promise<void>,
) {
  const runner = new TestApiClient();
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  const ids: string[] = [];
  let runtime: string | undefined;
  try {
    const identity = await runner.login(`comment-runner-${randomUUID()}@multica.ai`, "Runtime owner");
    const workspace = (await api.getWorkspaces()).find((entry) => entry.slug === slug)!;
    await api.addTestWorkspaceMember(workspace.id, identity.user.id);
    runner.setWorkspaceId(workspace.id);
    runner.setWorkspaceSlug(slug);
    // This synthetic provider has no daemon or executable.
    runtime = (await db.query(
      `INSERT INTO agent_runtime (workspace_id,name,runtime_mode,provider,status,device_info,metadata,owner_id,last_seen_at,visibility)
       VALUES ($1,'Grant fixture','cloud','e2e_grant','online','E2E','{}',$2,now(),'public') RETURNING id`,
      [workspace.id, identity.user.id],
    )).rows[0].id;
    const names = ["AtlasReview", "BirchReview"];
    for (const name of names) {
      const id = (await db.query(
        `INSERT INTO agent (workspace_id,name,description,instructions,runtime_mode,runtime_config,runtime_id,visibility,permission_mode,max_concurrent_tasks,owner_id)
         VALUES ($1,$2,'','','cloud','{}',$3,'workspace','public_to',1,$4) RETURNING id`,
        [workspace.id, name, runtime, identity.user.id],
      )).rows[0].id;
      ids.push(id);
      await db.query("INSERT INTO agent_invocation_target (agent_id,target_type,target_id) VALUES ($1,'workspace',$2)", [id, workspace.id]);
    }
    await run({ db, runner, names, ids });
  } finally {
    if (ids.length) {
      for (const table of ["document_run_grant", "comment_agent_grant", "agent_task_queue", "agent_invocation_target"]) {
        await db.query(`DELETE FROM ${table} WHERE agent_id=ANY($1::uuid[])`, [ids]);
      }
      await db.query("DELETE FROM agent WHERE id=ANY($1::uuid[])", [ids]);
    }
    if (runtime) await db.query("DELETE FROM agent_runtime WHERE id=$1", [runtime]);
    await db.end();
  }
}
