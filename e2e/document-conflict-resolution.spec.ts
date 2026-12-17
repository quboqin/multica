import { test } from "@playwright/test";
import { resolutions, resolveConflict } from "./document-conflict-resolution";
import { createTestApi, loginAsDefault } from "./helpers";

for (const action of resolutions) {
  test(`Web resolves the same conflicting draft by ${action}`, async ({ page }) => {
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      await resolveConflict(action, page, api, slug, id => page.goto(`/${slug}/documents/${id}`));
    } finally {
      await api.cleanup();
    }
  });
}
