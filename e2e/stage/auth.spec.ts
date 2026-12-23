import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { TestApiClient } from "../fixtures";

test("records real Stage authentication preparation without save workload", async () => {
  expect(process.env.DIAGNOSTIC_STAGE_PHASE).toBe("auth");
  expect(process.env.STAGE_REPORT_FILE).toBeTruthy();
  const file = process.env.STAGE_REPORT_FILE!;
  const waitsMs: number[] = [];
  let prepared = 0, rateLimitedResponses = 0;
  const record = (event: object) => appendFileSync(`${file}.auth.jsonl`, JSON.stringify(event) + "\n");
  try {
    for (let session = 1; session <= 10; session++) {
      const api = new TestApiClient();
      record({ event: "session-begin", session, at: new Date().toISOString() });
      await api.login(`stage-auth-${randomUUID()}@e2e.test`, "Stage authentication fixture",
        ms => waitsMs.push(ms), event => {
          if (event.event === "response" && event.status === 429) rateLimitedResponses++;
          record({ ...event, session });
        });
      expect(api.getToken()).toBeTruthy();
      prepared++;
      record({ event: "session-prepared", session, at: new Date().toISOString() });
    }
    record({ event: "preparation-completed", sessions: prepared, at: new Date().toISOString() });
    expect(prepared).toBe(10);
    expect(rateLimitedResponses).toBeGreaterThan(0);
    expect(waitsMs.length).toBeGreaterThan(0);
  } finally {
    writeFileSync(file, JSON.stringify({ phase: "auth", sessionsPrepared: prepared, rateLimitedResponses, waitsMs, commits: 0,
      scope: "Real authentication only; caller owns account/database cleanup. No save or UI SLA claim." }, null, 2));
  }
});
