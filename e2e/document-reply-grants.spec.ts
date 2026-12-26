import { test } from "@playwright/test";
import { checkDocumentReplyGrants } from "./document-reply-grants";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1500, height: 1000 } });

test("document replies replace queued grants, respect notes and report a blocked recipient", async ({ page }, info) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    await checkDocumentReplyGrants(api, page, slug, (id) => page.goto(`/${slug}/documents/${id}`), info);
  } finally {
    await api.cleanup();
  }
});
