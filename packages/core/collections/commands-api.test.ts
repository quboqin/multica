// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../api/client";

afterEach(() => vi.unstubAllGlobals());
it("validates option and row-move responses at the API boundary", async () => {
  const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ unexpected: true }), { headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  await expect(client.addCollectionFieldOption("table", "field", "New")).rejects.toThrow("Invalid field response");
  await expect(client.moveCollectionRecord("table", "a", "b", "after")).rejects.toThrow("Invalid record response");
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ target_id: "b", placement: "after" });
  fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ id: "field", name: "Stage", type: "select", config: { options: [{ id: "new", name: "New" }] } })));
  expect(await client.addCollectionFieldOption("table", "field", "New")).toMatchObject({ id: "field", config: { options: [{ id: "new", name: "New" }] } });
});

it("validates deletion responses and accepts the empty select catalog", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ unexpected: true })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: "field", name: "Stage", type: "select", config: {} })));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  await expect(client.deleteCollectionFieldOption("table", "field", "old")).rejects.toThrow("Invalid field response");
  expect(await client.deleteCollectionFieldOption("table", "field", "old")).toMatchObject({ id: "field", config: { options: [] } });
  expect(fetch.mock.calls[1]![0]).toBe("https://example.test/api/collections/table/fields/field/options/old");
  expect(fetch.mock.calls[1]![1].method).toBe("DELETE");
});

it("serializes option grouping and validates its record response", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ unexpected: true })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ records: [], groups: [], total: 0, next_cursor: null })));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  const query = { group_by: "tags", group_mode: "options" as const, group_key: "a" };
  await expect(client.listCollectionRecords("table", query, null)).rejects.toThrow();
  expect(await client.listCollectionRecords("table", query, null)).toMatchObject({ records: [], groups: [], total: 0 });
  expect(String(fetch.mock.calls[1]![0])).toContain("group_mode=options");
});
