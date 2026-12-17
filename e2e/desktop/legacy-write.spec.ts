import { test } from "./fixtures";
import { checkLegacyWrite } from "../document-legacy-write";

test.use({ recordDesktop: false, trace: "off" });

test("legacy saves preserve structured documents for further desktop editing", async ({ desktop }) => {
  await checkLegacyWrite(desktop.api, desktop.page, desktop.slug, (id) => desktop.openDocument(id));
});
