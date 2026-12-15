import { resolutions, resolveConflict } from "../document-conflict-resolution";
import { test } from "./fixtures";

test.use({ recordDesktop: false });

for (const action of resolutions) {
  test(`desktop resolves the same conflicting draft by ${action}`, async ({ desktop }) => {
    await resolveConflict(action, desktop.page, desktop.api, desktop.slug, id => desktop.openDocument(id));
  });
}
