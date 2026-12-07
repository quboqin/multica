// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());
it.each([
  null, { png: 7, source_hash: "a".repeat(64) },
  { png: "<svg/>", source_hash: "a".repeat(64) },
  { png: "aGVsbG8=", source_hash: "invalid" },
])("rejects malformed preview JSON %j", async (body) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })));
  await expect(new ApiClient("https://api.test").renderDocumentPlantUML("doc", "Alice -> Bob", { workspaceId: "ws" })).rejects.toThrow("Invalid PlantUML preview response");
});
it("binds the request to the document and workspace and passes cancellation", async () => {
  const body = { png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", source_hash: "a".repeat(64), future: true };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  expect(await new ApiClient("https://api.test").renderDocumentPlantUML("doc", "Alice -> Bob", { workspaceId: "ws", signal: controller.signal })).toEqual({ png: body.png, source_hash: body.source_hash });
  expect(fetch).toHaveBeenCalledWith("https://api.test/api/documents/doc/render/plantuml", expect.objectContaining({ method: "POST", signal: controller.signal, body: JSON.stringify({ source: "Alice -> Bob" }) }));
  expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("X-Workspace-ID")).toBe("ws");
});
