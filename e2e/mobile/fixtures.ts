import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { TestApiClient } from "../fixtures";

export async function seed() {
  const client = new TestApiClient();
  const suffix = randomUUID().slice(0, 8);
  await client.login(`native-${suffix}@e2e.test`, "Native document tester");
  const workspace = await client.ensureWorkspace("Native documents", `native-${suffix}`);
  await client.markUserOnboarded();
  const plain = await client.createIssue("Native plain document", { kind: "doc", description: "Native original body" });
  const structuredBody = `<!-- multica-document:1 -->\n\n<!-- multica:block ${randomUUID()} -->\n# Native structured source\n`;
  const structured = await client.createIssue("Native structured document", { kind: "doc", description: "Structured fixture" });
  const base = await client.cortexRequest(`/api/documents/${structured.id}/content`);
  assert.equal(base.status, 200);
  const saved = await client.cortexRequest(`/api/documents/${structured.id}/content/commit`, "POST", {
    mutation_id: randomUUID(), body: structuredBody, document_format: 1,
    base_version: base.body.version, expected_document_revision: base.body.document_revision,
  });
  assert.equal(saved.status, 200);
  const future = await client.createIssue("Native future document", { kind: "doc", description: "Future fixture" });
  const futureBody = "<!-- multica-document:99 -->\nFuture native source must remain unchanged";
  // A future backend response is a compatibility fixture, not a supported writer path.
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('multica.document_format','1',true)");
    await db.query("SELECT set_config('multica.document_write',id::text || ':' || document_revision::text,true) FROM issue WHERE id=$1 AND workspace_id=$2", [future.id, workspace.id]);
    await db.query("UPDATE issue SET description=$1 WHERE id=$2 AND workspace_id=$3", [futureBody, future.id, workspace.id]);
    await db.query("COMMIT");
  } finally { await db.end(); }
  const initial = new Map<string, { body: string; revision: number }>();
  for (const doc of [structured, future]) {
    const response = await client.cortexRequest(`/api/issues/${doc.id}`);
    assert.equal(response.status, 200);
    initial.set(doc.id, { body: response.body.description, revision: response.body.document_revision });
  }
  return {
    variables: { EMAIL: client.getEmail(), WORKSPACE: workspace.slug, PLAIN: plain.id, STRUCTURED: structured.id, FUTURE: future.id },
    async verify() {
      const changed = await client.cortexRequest(`/api/issues/${plain.id}`);
      assert.equal(changed.status, 200);
      assert.equal(changed.body.description, "Native updated body");
      assert.equal(changed.body.document_revision, plain.document_revision + 1);
      for (const [id, before] of initial) {
        const response = await client.cortexRequest(`/api/issues/${id}`);
        assert.equal(response.status, 200);
        assert.equal(response.body.description, before.body);
        assert.equal(response.body.document_revision, before.revision);
      }
      return { ordinaryWrite: true, structuredUnchanged: true, futureUnchanged: true };
    },
    async cleanup() {
      await client.deleteWorkspace();
      assert.equal((await client.getWorkspaces()).some((item) => item.id === workspace.id), false);
    },
  };
}
