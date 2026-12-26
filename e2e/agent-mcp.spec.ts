import { test, expect, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";
import { waitForPageText } from "./helpers";

// Agent Apps settings use the same edit permission as the agent profile.
//
// Auth and workspace membership use the real backend. App connections and the
// agent are network fixtures, so no provider credentials or agent runtime run.
// Assert the complete app grant list, including account scope and access level.

const E2E_WORKER =
  process.env.TEST_PARALLEL_INDEX ?? process.env.TEST_WORKER_INDEX ?? "0";
const E2E_RUN_ID =
  process.env.E2E_RUN_ID ?? `${Date.now().toString(36)}-${process.pid.toString(36)}`;
const EMAIL = `e2e-mcp-${E2E_WORKER}-${E2E_RUN_ID}@multica.ai`;
const NAME = "E2E MCP User";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "99999999-9999-4999-8999-999999999999";

interface SetupResult {
  slug: string;
  userId: string;
  workspaceId: string;
}

const clients: TestApiClient[] = [];

/** Log in via the real API, capture the authed user id, inject the token, and
 *  return the workspace slug + user id so the test can mock an agent owned
 *  (or not) by this exact user. */
async function loginCapturingUser(page: Page, asMember = false): Promise<SetupResult> {
  const owner = new TestApiClient();
  clients.push(owner);
  let api = owner;
  let data = await owner.login(EMAIL, NAME);
  const workspace = await owner.ensureWorkspace(
    `E2E MCP WS ${E2E_WORKER}`,
    `e2e-mcp-${E2E_WORKER}-${E2E_RUN_ID}`,
  );
  if (asMember) {
    api = new TestApiClient();
    clients.push(api);
    data = await api.login(`e2e-mcp-member-${E2E_WORKER}-${E2E_RUN_ID}@multica.ai`, "MCP Viewer");
    await owner.addTestWorkspaceMember(workspace.id, data.user.id);
    api.setWorkspaceId(workspace.id);
    api.setWorkspaceSlug(workspace.slug);
  }
  const userId: string | undefined = data?.user?.id;
  if (!userId) throw new Error("login did not return a user id");
  await api.markUserOnboarded();
  const token = api.getToken();
  if (!token) throw new Error("login did not return a token");
  await page.addInitScript((t) => {
    localStorage.setItem("multica_token", t);
    localStorage.setItem("multica:chat:isOpen", "false");
  }, token);
  return { slug: workspace.slug, userId, workspaceId: workspace.id };
}

function mockAgent(ownerId: string, workspaceId: string) {
  return {
    id: AGENT_ID,
    workspace_id: workspaceId,
    runtime_id: "22222222-2222-4222-8222-222222222222",
    name: "MCP Test Agent",
    description: "",
    instructions: "",
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "workspace",
    status: "idle",
    max_concurrent_tasks: 1,
    model: "",
    owner_id: ownerId,
    skills: [],
    created_at: "2026-06-30T00:00:00Z",
    updated_at: "2026-06-30T00:00:00Z",
    archived_at: null,
    archived_by: null,
    composio_toolkit_allowlist: [],
  };
}

/** Fixture active personal connections and capture the complete app grant list. */
async function mockApis(page: Page, ownerId: string, workspaceId: string) {
  let grants: Array<{ toolkit_slug: string; account_scope: string; level: string }> = [];
  const writes: unknown[] = [];

  await page.route("**/api/config", async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({ response, json: { ...config, feature_flags: { ...config.feature_flags, composio_mcp_apps: true } } });
  });
  await page.route("**/api/apps/catalog", (route) => route.fulfill({ json: {
    catalog_mode: "all",
    apps: [{ slug: "notion", name: "Notion", allowed: true }, { slug: "slack", name: "Slack", allowed: true }],
  } }));
  await page.route("**/api/apps", (route) => route.fulfill({ json: {
    catalog_mode: "all", allowed_toolkits: [], can_manage: true, team: [], agent_apps: [],
    personal: ["notion", "slack"].map((slug) => ({
      id: `conn-${slug}`, toolkit_slug: slug, status: "active", connected_at: "2026-06-30T00:00:00Z",
    })),
  } }));

  await page.route("**/api/agents**", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === `/api/agents/${AGENT_ID}/apps`) {
      if (req.method() === "PUT") {
        const body = req.postDataJSON();
        writes.push(body);
        grants = body.apps;
      }
      return route.fulfill({ json: { apps: grants.map((app) => ({ ...app, agent_id: AGENT_ID })) } });
    }

    if (req.method() === "GET" && url.pathname.endsWith(`/api/agents/${AGENT_ID}`)) {
      return route.fulfill({ json: mockAgent(ownerId, workspaceId) });
    }

    if (req.method() === "GET" && url.pathname.endsWith("/api/agents")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([mockAgent(ownerId, workspaceId)]),
      });
    }

    return route.fallback();
  });

  return () => writes;
}

test.describe("Agent Apps settings", () => {
  test.afterEach(async () => {
    for (const api of clients.splice(0)) await api.cleanup();
  });
  test("creator opens Apps settings and writes only the selected app grants", async ({
    page,
  }) => {
    const { slug, userId, workspaceId } = await loginCapturingUser(page);
    const getWrites = await mockApis(page, userId, workspaceId);

    await page.goto(`/${slug}/agents/${AGENT_ID}`);
    await waitForPageText(page, "MCP Test Agent");

    await page.getByRole("button", { name: "All settings", exact: true }).click();
    const tab = page.getByRole("tab", { name: "Apps", exact: true });
    await expect(tab).toBeVisible({ timeout: 15000 });
    await tab.click();

    await expect(page.getByText("Notion")).toBeVisible();
    await expect(page.getByText("Slack")).toBeVisible();

    const notionSwitch = page.getByRole("switch", { name: /Notion/i });
    await notionSwitch.click();
    await expect.poll(() => getWrites()).toEqual([{ apps: [{ toolkit_slug: "notion", account_scope: "personal", level: "write" }] }]);
    await expect(notionSwitch).toBeChecked();
    await expect(page.getByRole("switch", { name: /Slack/i })).not.toBeChecked();
    await notionSwitch.click();
    await expect.poll(() => getWrites()).toEqual([
      { apps: [{ toolkit_slug: "notion", account_scope: "personal", level: "write" }] },
      { apps: [] },
    ]);
    await expect(notionSwitch).not.toBeChecked();
  });

  test("a non-owner workspace member cannot access Apps settings", async ({ page }) => {
    const { slug, workspaceId } = await loginCapturingUser(page, true);
    await mockApis(page, OTHER_USER_ID, workspaceId);

    await page.goto(`/${slug}/agents/${AGENT_ID}`);
    await waitForPageText(page, "MCP Test Agent");

    await page.getByRole("button", { name: "All settings", exact: true }).click();
    await expect(page.getByRole("tab", { name: "General", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Apps", exact: true })).toHaveCount(0);
  });
});
