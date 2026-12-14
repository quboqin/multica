import { test } from "./fixtures";
import { checkDocumentGrants } from "../document-comment-grants";

test.use({ recordDesktop: false, trace: "off" });

test("desktop checks both document recipients when the preview is still loading", async ({ desktop }, info) => {
  await checkDocumentGrants(desktop.api, desktop.page, desktop.slug, desktop.openDocument, info, false);
});
