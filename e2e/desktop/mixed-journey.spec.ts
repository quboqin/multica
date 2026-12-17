import { expect, test } from "./fixtures";
import { mixedDocumentJourney } from "../document-mixed-journey";

test.use({ recordDesktop: false, trace: "off" });

test("mixed document journey preserves review anchors and exports the restored version", async ({ desktop }, info) => {
  const { page, app } = desktop;
  await mixedDocumentJourney({
    ...desktop,
    download: async (label, destination) => {
      const download = await app.evaluateHandle(({ BrowserWindow }, output) => ({
        done: new Promise<string>(resolve => {
          BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_, item) => {
            item.setSavePath(output);
            item.once("done", (_, state) => resolve(state));
          });
        }),
      }), destination);
      try {
        await page.getByRole("button", { name: label, exact: true }).click();
        expect(await download.evaluate(item => item.done)).toBe("completed");
      } finally {
        await download.dispose();
      }
    },
  }, info);
});
