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
