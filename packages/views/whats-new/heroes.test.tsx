import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import en from "../locales/en";
import zhHans from "../locales/zh-Hans";
import { COLLECTIONS_HERO, THEMES_HERO, ENVIRONMENTS_HERO, ANNOTATIONS_HERO, SNOOZE_HERO, VOICE_HERO, HeroFrame } from "./heroes";


const heroes = { "community-themes": THEMES_HERO, "environment-controls": ENVIRONMENTS_HERO, "chat-annotations": ANNOTATIONS_HERO, "inbox-snooze": SNOOZE_HERO, "desktop-voice-input": VOICE_HERO, "collection-numbers": COLLECTIONS_HERO };

function renderHero(id: string, locale: "en" | "zh-Hans") {
  const hero = heroes[id as keyof typeof heroes];
  return render(
    <I18nProvider locale={locale} resources={{ [locale]: locale === "en" ? en : zhHans }}>
      <HeroFrame hero={hero} />
    </I18nProvider>,
  );
}

describe("What's new hero art", () => {
  it.each([
    ["collection-numbers", ["Currency", "Formula", "1,234.50", "3.142"]],
    ["community-themes", ["Themes", "Search themes", "Install", "In use"]],
    ["environment-controls", ["Environments", "2 running", "Running", "Switch to window", "View logs"]],
    ["chat-annotations", ["1 annotation", "Add a comment…", "Add"]],
    ["inbox-snooze", ["Inbox", "Snooze until…", "1 hour", "3 hours", "1 day", "3 days"]],
    ["desktop-voice-input", ["Release to insert", "Leave a comment..."]],
  ])("draws %s from the product's own strings", (id, texts) => {
    const { container } = renderHero(id, "en");
    for (const text of texts) expect(container).toHaveTextContent(text);
  });

  it("follows the locale", () => {
    const { container } = renderHero("environment-controls", "zh-Hans");
    expect(container).not.toHaveTextContent("Environments");
    expect(container).not.toHaveTextContent("environments.");
  });

  it("stays out of the accessibility tree", () => {
    const { container } = renderHero("community-themes", "en");
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
  });
});
