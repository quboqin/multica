import { test, expect } from "./fixtures";
import { checkPendingNavigation } from "../document-tab-save";

test.use({ recordDesktop: false, trace: "off" });

test("late document receipts leave the other desktop tab's draft intact", async ({ desktop }) => {
  const { api, page } = desktop;
  const tabs = page.locator("[data-tab-frame]");
  const tabIds = new Map<string, string>();
  const open = async ({ id }: { id: string }) => {
    await desktop.openDocument(id);
    const active = tabs.filter({ has: page.locator('[data-tab-active="true"]') });
    const tabId = await active.getAttribute("data-tab-id");
    expect(tabId).toBeTruthy();
    expect([...tabIds.values()]).not.toContain(tabId);
    tabIds.set(id, tabId!);
  };
  await checkPendingNavigation(api, page, open, async (doc) => {
    const tabId = tabIds.get(doc.id);
    if (!tabId) return open(doc);
    const tab = page.locator(`[data-tab-id="${tabId}"]`);
    // The tab strip can show the same section label for both documents.
    await tab.locator("button").click();
    await expect(tab.locator('[data-tab-active="true"]')).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Document path" })
      .getByRole("link", { name: doc.title, exact: true })).toBeVisible();
  });
});
