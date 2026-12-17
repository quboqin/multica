import { expect, test } from "./fixtures";

for (const lostResponse of [false, true]) {
  test(`saves a private conflict copy${lostResponse ? " after a lost response without discarding new input" : " before navigating"}`, async ({
    desktop,
  }, info) => {
    const { page, api, app } = desktop;
    const context = app.context();
    test.setTimeout(180000);
    const copies = new Set<string>();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      const doc = await api.createIssue("Private conflict copy", {
        kind: "doc",
        description: "Original paragraph",
      });
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
        .body;
      await desktop.openDocument(doc.id);
      const editor = page
        .locator('[data-document-body] [contenteditable="true"]')
        .first();
      await expect(editor).toContainText("Original paragraph", {
        timeout: 60000,
      });
      await context.setOffline(true);
      await editor.fill("Retained local paragraph");
      await editor.press("Tab");
      await expect(
        page.getByText("Saved locally · not yet synced", { exact: true }),
      ).toBeVisible();
      expect(
        (
          await api.cortexRequest(
            `/api/documents/${doc.id}/content/commit`,
            "POST",
            {
              mutation_id: crypto.randomUUID(),
              body: "Remote paragraph",
              document_format: 0,
              base_version: base.version,
              expected_document_revision: base.document_revision,
            },
          )
        ).status,
      ).toBe(200);
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      const requests: unknown[] = [];
      await page.route(`**/api/documents/${doc.id}/copies`, async (route) => {
        requests.push(route.request().postDataJSON());
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        copies.add((await response.json()).id);
        if (lostResponse && requests.length === 1) await route.abort("failed");
        else await route.fulfill({ response });
      });
      await page
        .getByRole("button", { name: "Save private copy", exact: true })
        .click();
      if (lostResponse) {
        await expect(
          page.getByText(
            "Copy failed. Your draft is preserved. Retry the same copy.",
            { exact: true },
          ),
        ).toBeVisible();
        await editor.fill("Newer input after the copy");
        await editor.press("Tab");
        await page
          .getByRole("button", { name: "Retry private copy", exact: true })
          .click();
        await expect(
          page.getByRole("button", { name: "Open copy", exact: true }),
        ).toBeVisible();
        await expect(editor).toContainText("Newer input after the copy");
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        await page.screenshot({
          path: info.outputPath("desktop-copy-retained.png"),
        });
        await page
          .getByRole("button", { name: "Open copy", exact: true })
          .click();
      }
      await expect.poll(() => copies.size).toBe(1);
      const copyId = [...copies][0];
      await expect(
        page.locator(`[data-document-owner="${copyId}"]`),
      ).toBeVisible({ timeout: 20000 });
      await expect(editor).toContainText("Retained local paragraph");
      const access = (
        await api.cortexRequest(`/api/documents/${copyId}/access`)
      ).body;
      expect(access.scope).toBe("private");
      expect(
        (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
      ).toBe("Remote paragraph");
      if (!lostResponse)
        await page.screenshot({
          path: info.outputPath("desktop-private-copy.png"),
        });
      if (lostResponse) {
        await desktop.openDocument(doc.id);
        await page
          .getByRole("button", { name: /^Recover local drafts / })
          .last()
          .click();
        await expect(editor).toContainText("Newer input after the copy");
      }
      expect(errors).toEqual([]);
    } finally {
      await context.setOffline(false);
      for (const id of copies) await api.deleteIssue(id);
    }
  });
}
