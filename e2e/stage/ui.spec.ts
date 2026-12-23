import { installDocumentTiming, documentTiming } from "./page-timing";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { TestApiClient } from "../fixtures";
import { createMixedExportFixture } from "../document-export-fixture";
import { documentBlock } from "../../packages/core/documents/source";

function record(name: string, value: object) {
  const file = process.env.STAGE_REPORT_FILE;
  if (!file) throw new Error("STAGE_REPORT_FILE is required");
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...previous, [name]: value }, null, 2));
}

async function authenticate(context: BrowserContext, api: TestApiClient) {
  await context.addInitScript((token) => {
    if (window.top !== window) return;
    localStorage.setItem("multica_token", token!);
    localStorage.setItem("multica:chat:isOpen", "false");
  }, api.getToken());
}

const paint = (page: Page) => page.evaluate(() => new Promise<void>((done) =>
  requestAnimationFrame(() => requestAnimationFrame(() => done()))));

async function owner(api = new TestApiClient()) {
  const suffix = randomUUID();
  await api.login(`stage-ui-${suffix}@e2e.test`, "Stage UI tester");
  const slug = `stage-ui-${suffix}`;
  await api.ensureWorkspace("Stage UI synthetic workspace", slug);
  await api.markUserOnboarded();
  return { api, slug };
}

async function commit(api: TestApiClient, id: string, body: string) {
  const base = await api.cortexRequest(`/api/documents/${id}/content`);
  expect(base.status).toBe(200);
  const response = await api.cortexRequest(`/api/documents/${id}/content/commit`, "POST", {
    mutation_id: randomUUID(), base_version: base.body.version,
    expected_document_revision: base.body.document_revision, document_format: 1, body,
  });
  expect(response.status).toBe(200);
  return response.body;
}

test("confirmed changes become visible in an independent online session within 2s p95", async ({ browser }) => {
  const { api, slug } = await owner();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  const samples: number[] = [];
  const attempted: { marker: string; elapsedMs: number; visible: boolean }[] = [];
  let p95: number | undefined;
  try {
    const identity = await reader.login(`stage-reader-${randomUUID()}@e2e.test`, "Stage reader");
    const doc = await api.createIssue("Stage online visibility", { kind: "doc", description: "Initial visibility" });
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    await authenticate(context, reader);
    const page = await context.newPage();
    await page.goto(`/${slug}/documents/${doc.id}`);
    const body = page.locator(`[data-document-owner="${doc.id}"][data-document-body]`);
    await expect(body).toContainText("Initial visibility", { timeout: 30000 });
    const block = randomUUID();
    for (let i = 0; i < 20; i++) {
      const marker = `Stage confirmed update ${i} END`;
      const prefix = `<!-- multica-document:1 -->\n\n<!-- multica:block ${block} -->\n${marker}\n\n`;
      await commit(api, doc.id, prefix + "s".repeat(65536 - Buffer.byteLength(prefix)));
      const start = performance.now();
      let visible = false;
      try {
        // Observe the DOM directly: assertion polling intervals are not delivery latency.
        await body.evaluate((element, expected) => new Promise<void>((resolve, reject) => {
          let matched = false;
          const observer = new MutationObserver(check);
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error("Online update not visible in 10s")); }, 10000);
          function check() {
            if (matched || !element.textContent?.includes(expected)) return;
            matched = true;
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
          }
          observer.observe(element, { subtree: true, characterData: true, childList: true });
          check();
        }), marker);
        visible = true;
        samples.push(performance.now() - start);
      } finally { attempted.push({ marker, elapsedMs: performance.now() - start, visible }); }
    }
    p95 = [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
    expect(samples).toHaveLength(20);
    expect(p95).toBeLessThanOrEqual(2000);
    await page.screenshot({ path: test.info().outputPath("online-viewer.png") });
  } finally {
    record("online", { samplesMs: samples, attempted, p95Ms: p95, limitMs: 2000,
      timing: "API ACK received to independent viewer DOM update plus two animation frames; no reload or cache invalidation by test" });
    await context.close();
    await api.deleteWorkspace();
  }
});

test("a cold 2 MiB mixed document becomes editable within 3s", async ({ browser }) => {
  expect(process.env.PLANTUML_URL).toBeTruthy();
  expect(process.env.OFFICE_PREVIEW_URL).toBeTruthy();
  const context = await browser.newContext({ baseURL: process.env.STAGE_FRONTEND_URL });
  const api = new TestApiClient(context.request);
  const attachments: { statuses: number[]; decoded: boolean[] } = { statuses: [], decoded: [] };
  let page: Page | undefined;
  let criticalPath: Awaited<ReturnType<typeof documentTiming>> | undefined;
  await installDocumentTiming(context);
  let started = 0, elapsedMs: number | undefined, bytes = 0;
  const milestones: { observed: string; elapsedMs: number }[] = [];
  const milestone = (observed: string) => milestones.push({ observed, elapsedMs: performance.now() - started });
  try {
    const { slug } = await owner(api);
    const fixture = await createMixedExportFixture(api);
    const tail = documentBlock(randomUUID(), "Stage mixed page end\n");
    const size = 2 * 1024 * 1024;
    const paddingBytes = size - Buffer.byteLength(fixture.body + "\n\n" + tail);
    expect(paddingBytes).toBeGreaterThan(0);
    // Bounded paragraphs avoid a pathological single 2 MiB text node while preserving the full payload.
    const unit = "Stage mixed paragraph " + "p".repeat(490) + "\n\n";
    const padding = unit.repeat(Math.floor(paddingBytes / unit.length)) + "p".repeat(paddingBytes % unit.length);
    const source = fixture.body + padding + "\n\n" + tail;
    bytes = Buffer.byteLength(source);
    expect(bytes).toBe(size);
    await commit(api, fixture.doc.id, source);
    await authenticate(context, api);
    page = await context.newPage();
    page.on("response", response => {
      if (response.request().resourceType() === "image" && attachments.statuses.length < 8
          && /^\/api\/attachments\/[^/]+\/download$/.test(new URL(response.url()).pathname)) {
        attachments.statuses.push(response.status());
      }
    });
    started = performance.now();
    await page.goto(`/${slug}/documents/${fixture.doc.id}`, { waitUntil: "domcontentloaded" });
    milestone("navigation-domcontentloaded");
    const editor = page.locator(`[data-document-owner="${fixture.doc.id}"][data-document-body] .tiptap[contenteditable=true]`).first();
    await expect(editor).toBeVisible({ timeout: 60000 });
    milestone("editor-visible");
    await expect(editor).toContainText("Stage mixed page end");
    milestone("tail-present");
    await expect(editor.locator('[data-native-sheet] [role="gridcell"]').first()).toHaveText("20.0%");
    milestone("sheet-confirmed-value");
    await expect(editor.locator('[data-native-diagram="flowchart"]')).toBeVisible();
    await expect(editor.locator('[data-native-diagram="uml"]')).toBeVisible();
    await expect(editor.locator('[data-native-excalidraw] canvas').first()).toBeVisible();
    await expect(editor.locator('.mermaid-diagram-scroll iframe')).toBeVisible();
    await expect(editor.getByRole("img", { name: "PlantUML", exact: true })).toBeVisible();
    milestone("five-diagrams-visible");
    await editor.locator("p").first().click();
    await page.keyboard.press("ArrowRight");
    expect(await editor.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await paint(page);
    milestone("caret-interaction-and-paint");
    elapsedMs = performance.now() - started;
    criticalPath = await documentTiming(page);
    // Keep the original end point. Native image requests have no bearer header.
    attachments.decoded = await editor.locator(".image-node img").evaluateAll(images =>
      Promise.all(images.map(async node => {
        const image = node as HTMLImageElement;
        try {
          await image.decode();
          return image.naturalWidth === 24 && image.naturalHeight === 24;
        } catch { return false; }
      })));
    await page.screenshot({ path: test.info().outputPath("mixed-editable.png") });
    expect(attachments.decoded).toEqual([true, true]);
    for (const phase of ["source-parse", "source-commonmark", "editor-convert", "editor-set-content"]) expect(criticalPath.phases.some(entry => entry.phase === `multica-document:${phase}`)).toBe(true);
    for (const event of ["route-commit", "content-ready", "editor-commit", "editor-initialized", "editor-paint"]) expect(criticalPath.marks.some(entry => entry.event === "multica-document:" + event)).toBe(true);
    expect(elapsedMs).toBeLessThanOrEqual(3000);
  } finally {
    if (!criticalPath && page && !page.isClosed()) {
      try { criticalPath = await documentTiming(page); } catch { /* Preserve the workload failure and still clean its fixture. */ }
    }
    record("mixed", { criticalPath, attachments, bytes, elapsedMs, milestones, milestoneScope: "Sequential readiness observations, not isolated CPU parsing or rendering durations; all costs remain in the original window", failedAfterMs: elapsedMs === undefined && started ? performance.now() - started : undefined,
      limitMs: 3000, timing: "New browser context, route navigation to full mixed content/confirmed sheet/five diagrams and caret interaction; no route warmup" });
    await context.close();
    await api.deleteWorkspace();
  }
});
