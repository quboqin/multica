import { test, expect } from "@playwright/test";
import { appRail, loginAsDefault } from "./helpers";

test.describe("Settings", () => {
  test("updating workspace name reflects in the rail immediately", async ({
    page,
  }) => {
    const workspaceSlug = await loginAsDefault(page);

    await page.goto(`/${workspaceSlug}/settings?tab=workspace`);
    const nameInput = page.getByRole("textbox", { name: "Name", exact: true });
    await expect(nameInput).toBeVisible({ timeout: 15000 });
    const originalName = await nameInput.inputValue();
    const switcher = appRail(page).getByRole("button", { name: "Switch workspace" });
    const currentItem = page.getByRole("menuitem").and(page.locator('[aria-current="page"]'));
    const saveName = async (name: string) => {
      const saved = page.waitForResponse((response) =>
        /\/api\/workspaces\/[^/]+$/.test(new URL(response.url()).pathname) &&
        response.request().method() === "PATCH" &&
        response.request().postDataJSON()?.name === name,
      );
      await nameInput.fill(name);
      await nameInput.blur();
      expect((await saved).status()).toBe(200);
      await expect(page.getByText("Saved", { exact: true }).first()).toBeVisible({ timeout: 5000 });
    };
    const expectRailName = async (name: string) => {
      await switcher.click();
      await expect(currentItem).toContainText(name);
      await page.keyboard.press("Escape");
    };

    // Auto-save updates the existing rail menu without a navigation or reload.
    try {
      const newName = "Renamed WS " + Date.now();
      await saveName(newName);
      await expectRailName(newName);
    } finally {
      await saveName(originalName);
      await expectRailName(originalName);
    }
  });

  // Composio connect flow, fully mocked at the network boundary so it runs
  // without a configured COMPOSIO_API_KEY or a live Composio project. The
  // backend redirect is simulated by pointing the init endpoint's redirect_url
  // straight back at the settings page with ?connected=<slug> — exercising the
  // frontend's callback toast + connections refresh (MUL-3718) end to end.
  test("connecting a Composio toolkit shows a toast and refreshes the list", async ({
    page,
  }) => {
    await page.route("**/api/config", async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({ response, json: {
        ...config, feature_flags: { ...config.feature_flags, composio_mcp_apps: true },
      } });
    });
    const workspaceSlug = await loginAsDefault(page);
    const settingsUrl = `/${workspaceSlug}/settings?tab=integrations&integration=composio`;

    // Stateful: connections is empty until the (mocked) connect flow lands.
    let connected = false;

    await page.route("**/api/integrations/composio/toolkits", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          { slug: "notion", name: "Notion", connectable: true },
        ]),
      }),
    );

    await page.route("**/api/apps/catalog", (route) => route.fulfill({ json: {
      catalog_mode: "all",
      apps: [{ slug: "notion", name: "Notion", allowed: true }],
    } }));
    let refreshedAfterConnect = 0;
    await page.route("**/api/apps", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (connected) refreshedAfterConnect++;
      return route.fulfill({ json: {
        catalog_mode: "all", allowed_toolkits: [], can_manage: true, team: [], agent_apps: [],
        personal: connected ? [{
          id: "conn-notion-1", toolkit_slug: "notion", status: "active",
          connected_at: new Date().toISOString(), last_used_at: null,
        }] : [],
      } });
    });

    await page.route("**/api/apps/personal/connect", (route) => {
      // Composio would 302 through its hosted consent and back to our callback,
      // which emits CallbackRedirect's slug-less shape:
      // `/settings?tab=integrations&connected=<slug>`. The web proxy's
      // legacy-route redirect then prepends the last workspace slug, landing on
      // the real settings route. Mock that exact backend shape (NOT the final
      // slugged URL) so the test exercises the same redirect path real users hit.
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ toolkit_slug: "notion" });
      connected = true;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          redirect_url: `/settings?tab=integrations&connected=notion`,
        }),
      });
    });

    await page.goto(settingsUrl);
    await page.getByRole("button", { name: "Connect my account", exact: true }).click();

    // Notion starts disconnected → click Connect.
    await Promise.all([
      page.waitForURL((url) =>
        url.pathname === `/${workspaceSlug}/settings` &&
        url.searchParams.get("connected") === "notion",
      ),
      page.getByRole("button", { name: /^Connect$/ }).first().click(),
    ]);

    // Success toast from the simulated callback redirect.
    await expect(page.getByText("Account connected", { exact: true })).toBeVisible({ timeout: 10000 });

    // List refreshed without a manual reload: the Notion card now offers
    // Disconnect, and the one-shot ?connected param has been stripped.
    await expect(
      page.getByRole("button", { name: /Disconnect/ }).first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(page).not.toHaveURL(/connected=notion/);
    await expect(page).toHaveURL(new RegExp(`/${workspaceSlug}/settings\\?tab=apps$`));
    expect(refreshedAfterConnect).toBeGreaterThan(0);
  });
});
