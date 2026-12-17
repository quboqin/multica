import { expect, test } from "@playwright/test";
import pg from "pg";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";
import { randomUUID } from "node:crypto";
import { createColumns, readColumns, writeColumns } from "../packages/core/documents/columns";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";

test.use({viewport:{width:1600,height:1100}});
test("translates only selected sentences; cancellation and failure preserve the document",async({page})=>{
  test.setTimeout(180000);
  const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  const api=await createTestApi();const db=new pg.Client(process.env.DATABASE_URL);await db.connect();
  let agentId="",runtimeId="";
  try {
    const slug=await loginAsDefault(page);
    const ws=(await api.getWorkspaces())[0]!;
    const user=(await db.query('SELECT id FROM "user" WHERE email=$1',[api.getEmail()])).rows[0].id;
    runtimeId=(await db.query(`INSERT INTO agent_runtime (workspace_id,name,runtime_mode,provider,status,device_info,metadata,owner_id,last_seen_at) VALUES ($1,'Translation fixture','cloud','e2e_translation','online','E2E','{}',$2,now()) RETURNING id`,[ws.id,user])).rows[0].id;
    agentId=(await db.query(`INSERT INTO agent (workspace_id,name,description,instructions,runtime_mode,runtime_config,runtime_id,visibility,permission_mode,max_concurrent_tasks,owner_id) VALUES ($1,'Fixture translator','','','cloud','{}',$2,'private','private',1,$3) RETURNING id`,[ws.id,runtimeId,user])).rows[0].id;
    const selected="Hello world. Selected second sentence.";
    const text=`Before. ${selected} After.`;
    const doc=await api.createIssue("Selection translation",{kind:"doc",description:text});
    const original=(await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const paragraph=page.locator('[data-document-reading-content] .tiptap p').filter({hasText:"Hello world."});
    await expect(paragraph).toBeVisible({timeout:60000});
    const select=async(start:number,end:number)=>{
      await paragraph.evaluate((node,{start,end})=>{const text=node.firstChild!;const range=document.createRange();range.setStart(text,start);range.setEnd(text,end);window.getSelection()!.removeAllRanges();window.getSelection()!.addRange(range);node.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));},{start,end});
    };
    await select(text.indexOf(selected),text.indexOf(selected)+selected.length);
    await page.getByLabel("Agent",{exact:true}).selectOption(agentId);
    await page.getByLabel("Target language code").fill("zh");
    const created=page.waitForResponse(response=>response.url().endsWith(`/documents/${doc.id}/translations`)&&response.request().method()==="POST");
    await page.getByRole("button",{name:"Translate selection",exact:true}).click();
    const response=await created;expect(response.status()).toBe(201);const task=(await response.json()).task_id;
    const stored=(await db.query('SELECT context FROM agent_task_queue WHERE id=$1',[task])).rows[0].context;
    expect(stored.quote).toBe(selected);expect(JSON.stringify(stored)).not.toContain("Before.");expect(JSON.stringify(stored)).not.toContain("After.");
    // A deterministic simulated worker result; no installed agent CLI runs.
    await db.query(`UPDATE agent_task_queue SET status='completed',started_at=now(),completed_at=now(),result=$2 WHERE id=$1`,[task,JSON.stringify({output:"你好，世界。选中的第二句话。"})]);
    await expect(page.getByRole("status").filter({hasText:"你好"})).toBeVisible({timeout:15000});
    await page.screenshot({path:test.info().outputPath("document-translation.png"),fullPage:true});
    await select(text.indexOf("world"),text.indexOf("world")+5);
    const second=page.waitForResponse(response=>response.url().endsWith(`/documents/${doc.id}/translations`)&&response.request().method()==="POST");
    await page.getByRole("button",{name:"Translate selection",exact:true}).click();expect((await second).status()).toBe(201);
    await page.getByRole("button",{name:"Cancel translation",exact:true}).click();
    await expect(page.getByRole("status").filter({hasText:/^Cancelled$/})).toBeVisible({timeout:15000});
    const third=page.waitForResponse(response=>response.url().endsWith(`/documents/${doc.id}/translations`)&&response.request().method()==="POST");
    await page.getByRole("button",{name:"Translate selection",exact:true}).click();
    const thirdResponse=await third;expect(thirdResponse.status()).toBe(201);
    await db.query(`UPDATE agent_task_queue SET status='failed',completed_at=now(),error='Simulated provider failure' WHERE id=$1`,[(await thirdResponse.json()).task_id]);
    await expect(page.getByRole("status").filter({hasText:"Translation failed"})).toBeVisible({timeout:15000});
    const after=(await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(after.body).toBe(original.body);expect(after.version).toBe(original.version);
    expect((await db.query('SELECT count(*)::int AS count FROM comment WHERE issue_id=$1',[doc.id])).rows[0].count).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
    if(agentId){await db.query('DELETE FROM agent_task_queue WHERE agent_id=$1',[agentId]);await db.query('DELETE FROM agent WHERE id=$1',[agentId]);}
    if(runtimeId)await db.query('DELETE FROM agent_runtime WHERE id=$1',[runtimeId]);
    await db.end();
  }
});

test("a viewer replaces a column selection without sending stale text and loses access on revocation", async ({page,browser}) => {
  test.setTimeout(180000);
  const api=await createTestApi(), reader=new TestApiClient();
  const context=await browser.newContext({viewport:{width:1600,height:1100}});
  const db=new pg.Client(process.env.DATABASE_URL);await db.connect();
  let agentId="",runtimeId="";
  try {
    const slug=await loginAsDefault(page);
    const identity=await reader.login(`translation-viewer-${Date.now()}@multica.ai`,"Translation viewer");
    const doc=await api.createIssue("Readonly column translation",{kind:"doc",description:"initial"});
    await api.addTestWorkspaceMember(doc.workspace_id,identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);reader.setWorkspaceSlug(slug);await reader.markUserOnboarded();
    const owner=(await db.query('SELECT id FROM "user" WHERE email=$1',[api.getEmail()])).rows[0].id;
    runtimeId=(await db.query(`INSERT INTO agent_runtime (workspace_id,name,runtime_mode,provider,status,device_info,metadata,owner_id,last_seen_at,visibility) VALUES ($1,'Readonly translation','cloud','e2e_translation','online','E2E','{}',$2,now(),'public') RETURNING id`,[doc.workspace_id,owner])).rows[0].id;
    agentId=(await db.query(`INSERT INTO agent (workspace_id,name,description,instructions,runtime_mode,runtime_config,runtime_id,visibility,permission_mode,max_concurrent_tasks,owner_id) VALUES ($1,'Viewer translator','','','cloud','{}',$2,'workspace','public_to',1,$3) RETURNING id`,[doc.workspace_id,runtimeId,owner])).rows[0].id;
    await db.query("INSERT INTO agent_invocation_target (agent_id,target_type,target_id) VALUES ($1,'workspace',$2)",[agentId,doc.workspace_id]);
    const block=randomUUID(), raw=createColumns(), columns=readColumns(raw);
    const nested=documentSourceHeader+"\n\n"+documentBlock(block,"Before 😀 **你好** between **再见** after")
      +documentBlock(randomUUID(),"Other **结束** text");
    const payload=writeColumns(raw,columns.columns.map((column,i)=>i?column:{...column,body:nested}));
    const body=documentSourceHeader+"\n\n"+documentBlock(columns.id,documentFence("multica-columns",payload));
    const base=(await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const commit=await api.cortexRequest(`/api/documents/${doc.id}/content/commit`,"POST",{mutation_id:randomUUID(),base_version:base.version,expected_document_revision:base.document_revision,body,document_format:1});
    expect(commit.status).toBe(200);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/access`,"PUT",{scope:"private",scope_role:"view",expected_revision:1,collaborators:[{user_id:identity.user.id,role:"view"}]})).status).toBe(200);
    await context.addInitScript(token=>{localStorage.setItem("multica_token",token!);localStorage.setItem("multica:chat:isOpen","false");},reader.getToken());
    const viewer=await context.newPage();const errors:string[]=[];viewer.on("pageerror",e=>errors.push(e.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const text=viewer.locator('[data-document-reading-content] strong').filter({hasText:"你好"});
    await expect(text).toBeVisible({timeout:60000});
    await expect(viewer.locator('[data-document-body] [contenteditable="true"]')).toHaveCount(0);
    const endpoint = `/api/documents/${doc.id}/translations`;
    const panel = viewer.getByRole("region", { name: "Translation", exact: true });
    const translate = async (quote: string) => {
      const span = viewer.locator("[data-document-reading-content]").getByText(quote, { exact: true });
      await span.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      const created = viewer.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "POST");
      await viewer.getByRole("button", { name: "Translate selection", exact: true }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      const task: string = (await response.json()).task_id;
      const { rows } = await db.query(
        `SELECT t.context, g.permission, g.source_kind, g.granted_by
         FROM agent_task_queue t JOIN document_run_grant g ON g.task_id=t.id AND g.agent_id=t.agent_id
         WHERE t.id=$1 AND g.workspace_id=$2 AND g.issue_id=$3 AND t.agent_id=$4`,
        [task, doc.workspace_id, doc.id, agentId],
      );
      expect(rows).toEqual([{
        context: { type: "document_translation", quote, block_id: block, source_version: commit.body.version, target_language: "en" },
        permission: "view", source_kind: "translation", granted_by: identity.user.id,
      }]);
      await expect(panel.getByText(quote, { exact: true })).toBeVisible();
      return task;
    };
    const complete = async (task: string, output: string) => {
      const result = await db.query(
        `UPDATE agent_task_queue SET status='completed',started_at=now(),completed_at=now(),result=$2
         WHERE id=$1 AND agent_id=$3 AND status IN ('queued','running')`,
        [task, JSON.stringify({ output }), agentId],
      );
      expect(result.rowCount).toBe(1);
    };
    await viewer.getByLabel("Agent", { exact: true }).selectOption(agentId);
    await viewer.getByLabel("Target language code").fill("en");
    const first = await translate("你好");
    expect((await api.cortexRequest(`${endpoint}/${first}/cancel`, "POST")).status).toBe(404);
    // A queued task owns the pending slot until the simulated worker picks it up.
    const started = await db.query(
      "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1 AND agent_id=$2 AND status='queued'",
      [first, agentId],
    );
    expect(started.rowCount).toBe(1);
    const last = viewer.locator("[data-document-reading-content] strong").filter({ hasText: "结束" });
    // Start outside the active selection so Chromium extends a new range instead of dragging text.
    const from = (await viewer.locator("[data-document-reading-content] strong").filter({ hasText: "再见" }).boundingBox())!;
    const to = (await last.boundingBox())!;
    await viewer.mouse.move(from.x + 1, from.y + from.height / 2);
    await viewer.mouse.down();
    await viewer.mouse.move(to.x + to.width - 1, to.y + to.height / 2, { steps: 8 });
    await viewer.mouse.up();
    const highlighted = await viewer.evaluate(() => window.getSelection()?.toString());
    expect(highlighted).toMatch(/再见[\s\S]*结束/);
    const button = viewer.getByRole("button", { name: "Translate selection", exact: true });
    await expect(button).toBeDisabled();
    await expect(viewer.getByRole("alert").filter({ hasText: "Select saved text within one block" })).toBeVisible();
    await expect(panel).toHaveCount(0);
    await viewer.locator("[data-document-body]").first().screenshot({ path: test.info().outputPath("translation-range.png") });

    const second = await translate("再见");
    expect(first).not.toBe(second);


    // The first result arrives after the reader has switched to the second selection.
    await complete(first, "Hello");
    const original = await reader.cortexRequest(`${endpoint}/${first}`);
    expect(original.status).toBe(200);
    expect(original.body).toMatchObject({ quote: "你好", output: "Hello" });
    await expect(panel.getByRole("status")).toHaveText("Translating…");
    await complete(second, "Goodbye");
    await expect(panel.getByText("再见", { exact: true })).toBeVisible();
    await expect(panel.getByRole("status")).toHaveText("Goodbye", { timeout: 15000 });
    for (const task of [first, second]) {
      expect((await api.cortexRequest(`${endpoint}/${task}`)).status).toBe(404);
    }
    await viewer.screenshot({ path: test.info().outputPath("document-translation-viewer.png"), fullPage: true });
    expect((await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 2, collaborators: [],
    })).status).toBe(200);
    await expect(panel).toHaveCount(0, { timeout: 15000 });
    await expect(text).toHaveCount(0);
    for (const task of [first, second]) {
      const denied = await reader.cortexRequest(`${endpoint}/${task}`);
      expect(denied.status).toBe(404);
      expect(JSON.stringify(denied.body)).not.toMatch(/你好|再见|Hello|Goodbye/);
    }
    const after = await api.cortexRequest(`/api/documents/${doc.id}/content`);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ body, version: commit.body.version, document_revision: commit.body.document_revision });
    expect((await db.query("SELECT count(*)::int AS count FROM comment WHERE issue_id=$1",[doc.id])).rows[0].count).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();await reader.cleanup();await api.cleanup();
    if(agentId){await db.query("DELETE FROM agent_task_queue WHERE agent_id=$1",[agentId]);await db.query("DELETE FROM agent_invocation_target WHERE agent_id=$1",[agentId]);await db.query("DELETE FROM agent WHERE id=$1",[agentId]);}
    if(runtimeId)await db.query("DELETE FROM agent_runtime WHERE id=$1",[runtimeId]);
    await db.end();
  }
});
