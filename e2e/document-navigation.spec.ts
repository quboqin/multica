import { expect, test } from "@playwright/test";
import { checkPendingNavigation } from "./document-tab-save";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, trace: "off", video: "off" });

test("keeps pending document saves scoped across sidebar navigation", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    await checkPendingNavigation(
      api, page,
      ({ id }) => page.goto(`/${slug}/documents/${id}`),
      ({ title }) => page.getByRole("link", { name: title, exact: true }).click(),
    );
    await page.screenshot({ path: test.info().outputPath("navigation-save-isolation.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
