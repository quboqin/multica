import { expect, test } from "./fixtures";
import { checkDocumentReplyGrants } from "../document-reply-grants";

test.use({ recordDesktop: false, trace: "off" });

test("document replies replace queued grants, respect notes and report a blocked recipient", async ({ desktop }, info) => {
  await checkDocumentReplyGrants(desktop.api, desktop.page, desktop.slug, async (id) => {
    // The shell loaded the workspace roster before these database fixtures existed.
    await desktop.page.reload();
    await expect(desktop.page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await desktop.openDocument(id);
  }, info);
});
