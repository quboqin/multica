import { test } from "@playwright/test";
import { checkLegacyWrite } from "./document-legacy-write";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off" });

test("legacy saves respect body revisions and preserve structured documents for further editing", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    await checkLegacyWrite(api, page, slug, (id) => page.goto(`/${slug}/documents/${id}`));
  } finally {
    await api.cleanup();
  }
});
