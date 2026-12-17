import { expect, test } from "./fixtures";
import { checkDocumentGrants } from "../document-comment-grants";

test.use({ recordDesktop: false, trace: "off" });

test("desktop checks both document recipients when the preview is still loading", async ({ desktop }, info) => {
  await checkDocumentGrants(desktop.api, desktop.page, desktop.slug, async (id) => {
    // The shell loaded the workspace roster before these database fixtures existed.
    await desktop.page.reload();
    await expect(desktop.page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await desktop.openDocument(id);
  }, info, false);
});
