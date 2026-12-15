import { expect, type Page, type TestInfo } from "@playwright/test";
import { withGrantAgents } from "./document-comment-grants";
import type { TestApiClient } from "./fixtures";

export async function checkDocumentReplyGrants(
  api: TestApiClient,
  page: Page,
  slug: string,
  openDocument: (id: string) => Promise<unknown>,
  info: TestInfo,
) {
  await withGrantAgents(api, slug, async ({ db, runner, names, ids }) => {
    const [owner, guest] = ids;
    const doc = await api.createIssue("Reply permissions", { kind: "doc", description: "Private text" });
    const content = `/api/documents/${doc.id}/content`;
    const original = (await api.cortexRequest(content)).body;
    const comments = `/api/issues/${doc.id}/comments`;
    const root = await api.cortexRequest(comments, "POST", {
      content: `[@${names[0]}](mention://agent/${owner}) Review this`,
      agent_grants: [{ agent_id: owner, permission: "edit" }],
    });
    expect(root.status).toBe(201);
    const tasks = async () => (await db.query(
      `SELECT t.id,t.agent_id,t.status,t.trigger_comment_id,g.permission,g.source_comment_id
       FROM agent_task_queue t LEFT JOIN document_run_grant g ON g.task_id=t.id AND g.issue_id=t.issue_id AND g.agent_id=t.agent_id
       WHERE t.issue_id=$1`, [doc.id],
    )).rows;
    const initial = await tasks();
    expect(initial).toEqual([{
      id: expect.any(String), agent_id: owner, status: "queued", trigger_comment_id: root.body.id,
      permission: "edit", source_comment_id: root.body.id,
    }]);
    await openDocument(doc.id);
    await expect(page.getByText("Review this", { exact: false }).first()).toBeVisible({ timeout: 30000 });
    // Recipient preview refreshes also use POST. Only the exact comments
    // endpoint creates a reply, and each click must produce one such write.
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === comments) {
        writes.push(request.postDataJSON().parent_id);
      }
    });
    const editor = page.locator('.ProseMirror[data-placeholder="Leave a reply..."], .ProseMirror:has([data-placeholder="Leave a reply..."])').first();
    const start = async (text: string) => {
      if (!(await editor.isVisible())) await page.getByTestId("reply-composer-shell").first().click();
      await editor.fill(text);
      // The placeholder locator stops matching as soon as the reply has text.
      await expect(page.locator(".ProseMirror:focus")).toHaveText(text);
      await page.keyboard.press("End");
    };
    const mention = async (name: string) => {
      // The mention menu briefly owns focus. Wait for the original reply
      // editor and its caret before sending a document-level shortcut.
      const focused = await page.locator(".ProseMirror:focus").elementHandle();
      if (!focused) throw new Error("Missing focused reply editor");
      const draft = await focused.textContent();
      const sent = writes.length;
      await page.keyboard.press("Space");
      await page.keyboard.type("@" + name);
      await page.locator('[data-kind="mention"]').getByText(name, { exact: true }).click();
      await expect.poll(() => focused.evaluate((node, expected) => {
        const selection = document.getSelection();
        const text = node.textContent ?? "";
        return {
          focused: document.activeElement === node,
          caret: selection?.isCollapsed && node.contains(selection.anchorNode),
          draft: !!expected.draft && text.includes(expected.draft),
          mention: text.includes(expected.name),
        };
      }, { draft, name })).toEqual({ focused: true, caret: true, draft: true, mention: true });
      await focused.dispose();
      expect(writes).toHaveLength(sent);
    };
    const dialog = page.getByTestId("agent-access-grant-dialog");
    const post = async (confirm: boolean) => {
      const sent = writes.length;
      const [response] = await Promise.all([
        page.waitForResponse((res) => res.url().endsWith(comments) && res.request().method() === "POST"),
        confirm ? dialog.getByRole("button", { name: "Allow and send" }).click() : page.keyboard.press("ControlOrMeta+Enter"),
      ]);
      expect(response.status()).toBe(201);
      const reply = await response.json();
      expect(reply.parent_id).toBe(root.body.id);
      await expect(page.locator("#comment-" + reply.id)).toBeVisible();
      expect(writes).toHaveLength(sent + 1);
      return reply;
    };
    await start("Continue this thread");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(dialog).toContainText(names[0]);
    await expect(dialog).not.toContainText(names[1]);
    await dialog.locator('input[value="none"]').check();
    const continued = await post(true);
    const cleared = {
      ...initial[0], trigger_comment_id: continued.id, permission: null, source_comment_id: null,
    };
    expect(await tasks()).toEqual([cleared]);
    expect((await db.query(
      "SELECT binding_state FROM comment_agent_grant WHERE comment_id=$1 AND agent_id=$2 AND bound_task_id=$3",
      [root.body.id, owner, initial[0].id],
    )).rows).toEqual([{ binding_state: "superseded" }]);

    await start("/note Context only");
    await mention(names[1]);
    const note = await post(false);
    expect(note.content).toContain("mention://agent/" + guest);
    expect(note.trigger_outcomes ?? []).toEqual([]);
    expect(await tasks()).toEqual([cleared]);

    // An explicit recipient replaces the implicit thread owner.
    await start("Only the second reviewer");
    await mention(names[1]);
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(dialog).toContainText(names[1]);
    await expect(dialog).not.toContainText(names[0]);
    await dialog.locator('input[value="edit"]').check();
    const redirected = await post(true);
    expect(redirected.trigger_outcomes).toEqual([expect.objectContaining({ target_id: guest, status: "queued" })]);
    const redirectedTasks = await tasks();
    expect(redirectedTasks).toHaveLength(2);
    expect(redirectedTasks).toContainEqual(cleared);
    const guestTask = redirectedTasks.find((t) => t.agent_id === guest);
    expect(guestTask).toMatchObject({
      status: "queued", trigger_comment_id: redirected.id, permission: "edit", source_comment_id: redirected.id,
    });

    await start("Please check both");
    await mention(names[1]);
    await mention(names[0]);
    await page.keyboard.press("ControlOrMeta+Enter");
    await dialog.getByRole("group", { name: names[0] }).locator('input[value="none"]').check();
    await dialog.getByRole("group", { name: names[1] }).locator('input[value="view"]').check();
    // Revoke invocation after the preview, before the author confirms.
    expect((await db.query("DELETE FROM agent_invocation_target WHERE agent_id=$1 AND target_type='workspace'", [owner])).rowCount).toBe(1);
    const partial = await post(true);
    expect(partial.trigger_outcomes).toHaveLength(2);
    expect(partial.trigger_outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ target_id: owner, status: "blocked", reason_code: "invocation_not_allowed" }),
      expect.objectContaining({ target_id: guest, status: "coalesced" }),
    ]));
    await expect(page.getByText(/Comment posted, but .*AtlasReview wasn't triggered/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("partial.png") });
    const after = await tasks();
    expect(after).toHaveLength(2);
    expect(after).toEqual(expect.arrayContaining([cleared, {
      id: guestTask.id, agent_id: guest, status: "queued", trigger_comment_id: partial.id,
      permission: "view", source_comment_id: partial.id,
    }]));
    expect((await db.query(
      "SELECT agent_id,binding_state,bound_task_id FROM comment_agent_grant WHERE comment_id=$1",
      [partial.id],
    )).rows).toEqual([{ agent_id: guest, binding_state: "bound", bound_task_id: guestTask.id }]);
    expect((await runner.cortexRequest(content)).status).toBe(404);
    expect((await api.cortexRequest(content)).body).toMatchObject({
      body: "Private text", version: original.version, document_revision: original.document_revision,
    });
    const saved = (await api.cortexRequest(comments)).body;
    const replies = [continued, note, redirected, partial];
    expect(writes).toEqual(Array(4).fill(root.body.id));
    expect(new Set(replies.map(reply => reply.id)).size).toBe(4);
    expect(saved.filter((comment: { parent_id: string }) => comment.parent_id === root.body.id)).toHaveLength(4);
    for (const reply of replies) {
      expect(saved).toContainEqual(expect.objectContaining({ id: reply.id, content: reply.content, parent_id: root.body.id }));
    }
  });
}
