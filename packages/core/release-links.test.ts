// @vitest-environment node
import { expect, it } from "vitest";
import { DESKTOP_DOWNLOAD_URL, RELEASES_URL, releaseNotesUrl } from "./release-links";

it("uses this fork for downloads, history and versioned notes", () => {
  expect(RELEASES_URL).toBe("https://github.com/quboqin/multica/releases");
  expect(DESKTOP_DOWNLOAD_URL).toBe("https://github.com/quboqin/multica/releases/latest");
  expect(releaseNotesUrl("0.9.8")).toBe("https://github.com/quboqin/multica/releases/tag/v0.9.8");
  expect(releaseNotesUrl("v0.9.7")).toBe("https://github.com/quboqin/multica/releases/tag/v0.9.7");
});
