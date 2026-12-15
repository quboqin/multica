import { randomUUID } from "node:crypto";
import { loginAsDefault } from "../helpers";
import { selectCodeLine } from "../document-code-selection";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false });

// Two different documents isolate the shared parser from version conflicts.
test("a busy private Mermaid parser leaves a retryable draft on the declined client", async ({ desktop, page }) => {
  const { api, page: native } = desktop;
  const slug = await loginAsDefault(page);
  expect(slug).toBe(desktop.slug);
  const clients = [];
  for (const client of [page, native]) {
    const doc = await api.createIssue("Shared renderer", { kind: "doc", description: "Before" });
    const path = `/api/documents/${doc.id}/content`;
    const read = async () => {
      const result = await api.cortexRequest(path);
      expect(result.status).toBe(200);
      return result.body;
    };
    const base = await read();
    const source = "flowchart LR\nA --> B";
    const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${randomUUID()} -->\n\`\`\`mermaid\n${source}\n\`\`\`\n`;
    const saved = await api.cortexRequest(path + "/commit", "POST", {
      mutation_id: randomUUID(), body, document_format: 1,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    const baseline = await read();
    if (client === native) await desktop.openDocument(doc.id);
    else await page.goto(`/${slug}/documents/${doc.id}`);
    const code = client.locator(".code-block-wrapper:visible > pre code");
    await expect(code).toHaveText(source, { timeout: 30000 });
    const drafts = () => client.evaluate(id => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
      .map(([, value]) => JSON.parse(value).body), doc.id);
    clients.push({ client, code, drafts, read, baseline, url: "**" + path + "/commit" });
  }

  // Both UI saves go through the real API. Only synchronize their delivery.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  const results = await Promise.all(clients.map(async item => {
    const { client, code, url } = item;
    await client.route(url, async route => {
      if (++waiting === 2) release();
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      await selectCodeLine(code, "A --> B");
      await client.keyboard.press("ArrowRight");
      const response = client.waitForResponse(url, { timeout: 20000 });
      await client.keyboard.insertText(" --> C");
      await expect(code).toHaveText("flowchart LR\nA --> B --> C");
      return { ...item, response: await response };
    } finally {
      release();
    }
  }));
  expect(results.map(r => r.response.status()).sort()).toEqual([200, 503]);
  const declined = results.find(r => r.response.status() === 503)!;
  expect(await declined.response.json()).toMatchObject({ code: "diagram_analysis_unavailable" });
  expect(await declined.read()).toEqual(declined.baseline);
  const submitted = declined.response.request().postDataJSON();
  expect(await declined.drafts()).toEqual([submitted.body]);
  const retry = declined.client.waitForResponse(declined.url);
  await declined.client.getByRole("button", { name: "Save draft", exact: true }).click();
  const acknowledged = await retry;
  expect(acknowledged.request().postDataJSON()).toEqual(submitted);
  expect(acknowledged.status()).toBe(200);
  for (const result of results) {
    expect(result.response.request().postDataJSON().body).toContain("A --> B --> C");
    expect(await result.read()).toMatchObject({
      body: result.response.request().postDataJSON().body,
      version: result.baseline.version + 1,
    });
    await expect.poll(result.drafts).toEqual([]);
  }
});
