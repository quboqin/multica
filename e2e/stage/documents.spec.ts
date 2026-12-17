import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import pg from "pg";
import { TestApiClient } from "../fixtures";

test("measures document saves or independent hourly version growth", async () => {
  const phase = process.env.DIAGNOSTIC_STAGE_PHASE;
  expect(["load", "growth"]).toContain(phase);
  expect(process.env.STAGE_REPORT_FILE).toBeTruthy();
  const clients: TestApiClient[] = [];
  const documents: string[] = [];
  const samples: number[] = [];
  const growth: { elapsedMs: number; versions: number; bodyBytes: number; rowBytes: number }[] = [];
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  let started = 0, commits = 0;
  const record = async () => {
    const { rows } = await db.query("SELECT count(*)::int AS versions, coalesce(sum(octet_length(body)),0)::float8 AS body_bytes, coalesce(sum(pg_column_size(v)),0)::float8 AS row_bytes FROM document_version v WHERE issue_id=ANY($1::uuid[])", [documents]);
    growth.push({ elapsedMs: performance.now() - started, versions: rows[0].versions, bodyBytes: rows[0].body_bytes, rowBytes: rows[0].row_bytes });
  };
  const authWaitsMs: number[] = [];
  try {
    const sessions = [];
    for (let i = 0; i < (phase === "load" ? 10 : 1); i++) {
      const api = new TestApiClient(); clients.push(api);
      const suffix = randomUUID();
      await api.login(`stage-${suffix}@e2e.test`, "Stage synthetic tester", (ms) => authWaitsMs.push(ms));
      await api.ensureWorkspace("Stage synthetic workspace", `stage-${suffix}`);
      const doc = await api.createIssue("Stage document", { kind: "doc", description: "Stage baseline" });
      documents.push(doc.id);
      const initial = await api.cortexRequest(`/api/documents/${doc.id}/content`);
      expect(initial.status).toBe(200);
      sessions.push({ api, id: doc.id, block: randomUUID(), base: initial.body, count: 0 });
    }
    started = performance.now();
    await record();
    const completed = await Promise.allSettled(sessions.map(async (session) => {
      let nextSample = 60000;
      while (phase === "load" ? session.count < 100 : performance.now() - started < 3600000) {
        const scheduled = performance.now();
        const prefix = `<!-- multica-document:1 -->\n\n<!-- multica:block ${session.block} -->\n# Stage ${session.count}\n\n`;
        const body = prefix + "s".repeat(65536 - Buffer.byteLength(prefix));
        expect(Buffer.byteLength(body)).toBe(65536);
        const begin = performance.now();
        const response = await session.api.cortexRequest(`/api/documents/${session.id}/content/commit`, "POST", {
          mutation_id: randomUUID(), body, document_format: 1,
          base_version: session.base.version, expected_document_revision: session.base.document_revision,
        });
        samples.push(performance.now() - begin);
        expect(response.status).toBe(200);
        session.base = response.body;
        session.count++; commits++;
        if (phase === "growth") {
          if (performance.now() - started >= nextSample) { await record(); nextSample += 60000; }
          await new Promise((done) => setTimeout(done, Math.max(0, scheduled + 1500 - performance.now())));
        }
      }
    }));
    await record();
    for (const result of completed) if (result.status === "rejected") throw result.reason;
    expect(growth.at(-1)!.versions - growth[0]!.versions).toBe(commits);
    if (phase === "load") {
      expect(commits).toBe(1000);
      expect([...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]).toBeLessThanOrEqual(500);
    } else expect(performance.now() - started).toBeGreaterThanOrEqual(3600000);
  } finally {
    writeFileSync(process.env.STAGE_REPORT_FILE!, JSON.stringify({ phase, authWaitsMs, sessions: clients.length, commits, bodyBytes: 65536,
      elapsedMs: started ? performance.now() - started : 0, samplesMs: samples, growth,
      scope: "Independent authenticated API writers, one document/workspace per session; no UI visibility, shared-document conflict or S3 claim" }, null, 2));
    const cleaned = await Promise.allSettled(clients.map((client) => client.deleteWorkspace()));
    await db.end();
    for (const result of cleaned) if (result.status === "rejected") throw result.reason;
  }
});
