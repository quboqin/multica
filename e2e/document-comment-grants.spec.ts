import { test } from "@playwright/test";
import { checkDocumentGrants } from "./document-comment-grants";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1500, height: 1000 } });

test("document preserves the draft on failed grant preview and checks both recipients on retry", async ({ page }, info) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    await checkDocumentGrants(api, page, slug, (id) => page.goto(`/${slug}/documents/${id}`), info, true);
  } finally {
    await api.cleanup();
  }
});
