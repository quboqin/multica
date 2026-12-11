// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());
const source = "\ufeff@startuml\r\nA -> B: 中文\r\n@enduml";
async function response() {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return { contract: "diagram-elements-v1", parser: "plantuml@future-server-version", status: "counted", kind: "future-safe-kind", count: 3,
    sourceHash: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""),
    categories: { nodes: 2, edges: 1, containers: 0, notes: 0, activations: 0, destructions: 0, branches: 0, events: 0, dataItems: 0, series: 0 },
  };
}
it.each([
  { status: "unsupported", count: null, categories: null }, { count: 0 }, { count: 1001 }, { count: -1 },
  { sourceHash: "a".repeat(64) }, { contract: "unknown" }, { parser: "" }, { categories: {} }, { count: 3.5 },
])("rejects malformed, unknown, over-limit or stale results %j", async patch => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...await response(), ...patch }))));
  await expect(new ApiClient("https://api.test").analyzeDocumentPlantUML("doc", source, { workspaceId: "ws" })).rejects.toThrow("Invalid PlantUML analysis response");
});
it("uses exact source, document/workspace and cancellation without pinning installed clients to a server parser version", async () => {
  const expected = await response();
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...expected, future: true })));
  vi.stubGlobal("fetch", fetch);
  const { signal } = new AbortController();
  expect(await new ApiClient("https://api.test").analyzeDocumentPlantUML("doc", source, { workspaceId: "ws", signal })).toEqual(expected);
  expect(fetch).toHaveBeenCalledWith("https://api.test/api/documents/doc/analyze/plantuml", expect.objectContaining({ method: "POST", signal, body: JSON.stringify({ source }) }));
  expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("X-Workspace-ID")).toBe("ws");
});
