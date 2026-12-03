import { describe, expect, it } from "vitest";
import { compareVersions, parseVersion } from "@multica/core/whats-new";
import { WHATS_NEW_DECK_SINCE, WHATS_NEW_RELEASES } from "./releases";

describe("WHATS_NEW_RELEASES", () => {
  it("gives every release since the deck at least one highlight with hero art", () => {
    const since = parseVersion(WHATS_NEW_DECK_SINCE)!;
    const missing = WHATS_NEW_RELEASES.filter(
      (r) => compareVersions(parseVersion(r.version)!, since) >= 0 && !r.highlights.some((h) => h.hero),
    ).map((r) => r.version);
    expect(missing).toEqual([]);
  });
});

it("announces this fork’s versions with translated feature copy", () => {
  expect(WHATS_NEW_RELEASES[0]?.version).toBe("0.9.10");
  expect(WHATS_NEW_RELEASES.some((release) => release.version === "0.9.7")).toBe(true);
  expect(WHATS_NEW_RELEASES.some((release) => release.version === "0.10.0")).toBe(false);
  for (const release of WHATS_NEW_RELEASES) {
    for (const highlight of release.highlights) {
      for (const locale of ["en", "zh-Hans", "zh-Hant", "fr", "es", "ja", "ko", "ru"] as const) {
        expect(highlight.copy[locale]?.title).toBeTruthy();
        expect(highlight.copy[locale]?.body).toBeTruthy();
      }
    }
  }
});
