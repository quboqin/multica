import { expect, test, type Locator } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { createTestApi, loginAsDefault } from "./helpers";

async function measureGroup(group: Locator) {
  return group.evaluate((section) => {
    const table = section.querySelector("table")!;
    const body = table.querySelector("tbody")!.getBoundingClientRect();
    const create = Array.from(section.querySelectorAll("button")).find((button) => button.textContent?.includes("New row"))!;
    const bounds = create.getBoundingClientRect();
    return {
      gap: bounds.top - body.bottom,
      insideTable: table.contains(create),
      tailSpace: section.getBoundingClientRect().bottom - table.getBoundingClientRect().bottom,
    };
  });
}

test("keeps each group's creation row with its records before totals and group spacing", async ({ page }, info) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const collection = await api.createCollection("Group row layout acceptance");
    const root = `/api/collections/${collection.id}`;
    const stageResponse = await api.cortexRequest(`${root}/fields`, "POST", {
      name: "Stage", type: "select", config: { options: [
        { name: "First group", color: "#2563eb" },
        { name: "Middle group with long name", color: "#16a34a" },
        { name: "Last empty group", color: "#ca8a04" },
      ] },
    });
    expect(stageResponse.status, JSON.stringify(stageResponse.body)).toBe(201);
    const stage = stageResponse.body;
    expect((await api.cortexRequest(`${root}/fields`, "POST", { name: "Amount", type: "number" })).status).toBe(201);
    for (const [index, option] of stage.config.options.entries()) {
      if (index === 2) continue;
      expect((await api.cortexRequest(`${root}/records`, "POST", {
        title: `Example ${index + 1}: a long record title that remains readable at different row heights`,
        fields: { [stage.id]: option.id },
      })).status).toBe(201);
    }
    const slug = await loginAsDefault(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/${slug}/collections/${collection.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Stage", exact: true }).click();
    await page.keyboard.press("Escape");
    const groups = page.locator("[data-collection-group]");
    await expect(groups).toHaveCount(4);
    await page.screenshot({ path: info.outputPath("group-rows.png"), animations: "disabled" });
    const measurements = await Promise.all((await groups.all()).map(measureGroup));
    await writeFile(info.outputPath("group-measurements.json"), JSON.stringify(measurements, null, 2));
    await info.attach("group-measurements", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });
    for (const measurement of measurements) {
      expect(measurement.insideTable).toBe(true);
      expect(Math.abs(measurement.gap)).toBeLessThanOrEqual(1);
      expect(measurement.tailSpace).toBeGreaterThanOrEqual(16);
    }
    await expect(page.getByText("Search, filters and groups show matching rows without nesting.")).toHaveCount(0);

    for (const group of await groups.all()) {
      const key = await group.getAttribute("data-collection-group");
      await group.getByRole("button", { name: "New row", exact: true }).click();
      const input = group.getByRole("textbox", { name: "New row title", exact: true });
      await expect(group.locator("table").getByRole("textbox", { name: "New row title", exact: true })).toBeVisible();
      const title = `Created in ${key}`;
      await input.fill(title);
      const response = page.waitForResponse((res) => res.url().endsWith(`${root}/records`) && res.request().method() === "POST");
      await input.press("Enter");
      const record = await (await response).json();
      const saved = await api.cortexRequest(`${root}/records?record_id=${record.id}`);
      expect(saved.body.records[0].fields[stage.id] ?? null).toBe(key === "__none__" ? null : key);
      await expect(input).toHaveValue("");
      await input.press("Escape");
    }

    await page.route(`**${root}/records?**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("group_key") && !url.searchParams.has("aggregate")) url.searchParams.set("limit", "1");
      await route.continue({ url: url.toString() });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const more = groups.first().getByRole("button", { name: /Load more/ });
    await expect(more).toBeVisible();
    await expect(groups.first().locator("table").getByRole("button", { name: /Load more/ })).toBeVisible();
    expect((await more.boundingBox())!.y).toBeLessThan((await groups.first().getByRole("button", { name: "New row", exact: true }).boundingBox())!.y);
    await page.screenshot({ path: info.outputPath("group-pagination.png"), animations: "disabled" });
    await more.click();
    await expect(more).toHaveCount(0);
    await expect(groups.first().getByText("Sum 0", { exact: true })).toBeVisible();
    for (const width of [435, 360]) {
      await page.setViewportSize({ width, height: 900 });
      const group = groups.first();
      await group.locator("table").evaluate((table) => { table.parentElement!.scrollLeft = 180; });
      await group.getByRole("button", { name: "New row", exact: true }).click();
      const input = group.getByRole("textbox", { name: "New row title", exact: true });
      await input.fill("Long draft title at narrow width");
      const bounds = (await input.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      const footer = group.locator("tfoot");
      expect(await footer.locator("tr").first().textContent()).not.toContain("Sum");
      expect(await footer.locator("tr").last().textContent()).toContain("Sum");
      await page.screenshot({ path: info.outputPath(`group-input-${width}.png`), animations: "disabled" });
      await input.press("Escape");
    }
  } finally { await api.cleanup(); }
});

test("preserves combination and individual-option creation fields", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const collection = await api.createCollection("Multi-select creation acceptance");
    const root = `/api/collections/${collection.id}`;
    const tagsResponse = await api.cortexRequest(`${root}/fields`, "POST", {
      name: "Tags", type: "multi_select", config: { options: [
        { name: "Research", color: "#2563eb" }, { name: "Design", color: "#16a34a" },
      ] },
    });
    expect(tagsResponse.status).toBe(201);
    const tags = tagsResponse.body;
    const options = tags.config.options.map((option: { id: string }) => option.id);
    const shared = (await api.cortexRequest(`${root}/records`, "POST", { title: "Shared record", fields: { [tags.id]: options } })).body;
    const slug = await loginAsDefault(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/${slug}/collections/${collection.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Tags", exact: true }).click();
    await page.keyboard.press("Escape");
    for (const mode of ["values", "options"]) {
      if (mode === "options") {
        await page.getByRole("button", { name: /Group\s*Tags/ }).click();
        await page.getByRole("checkbox", { name: "Group by individual options" }).check();
        await page.keyboard.press("Escape");
      }
      const group = mode === "values"
        ? page.locator("[data-collection-group]").filter({ has: page.locator(`[data-collection-record="${shared.id}"]`) })
        : page.locator(`[data-collection-group="${options[0]}"]`);
      await group.getByRole("button", { name: "New row", exact: true }).click();
      const input = group.getByRole("textbox", { name: "New row title", exact: true });
      await input.fill(`Created in ${mode}`);
      const response = page.waitForResponse((res) => res.url().endsWith(`${root}/records`) && res.request().method() === "POST");
      await input.press("Enter");
      const record = await (await response).json();
      const saved = await api.cortexRequest(`${root}/records?record_id=${record.id}`);
      expect(saved.body.records[0].fields[tags.id].sort()).toEqual((mode === "values" ? [...options] : [options[0]]).sort());
      await expect(input).toHaveValue("");
      await input.press("Escape");
    }
  } finally { await api.cleanup(); }
});
