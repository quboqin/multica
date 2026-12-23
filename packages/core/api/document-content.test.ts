// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => { vi.unstubAllGlobals(); performance.clearMarks(); performance.clearMeasures(); });
it("bypasses HTTP caches throughout draft reauthorization", async () => {
  const fetch = vi.fn().mockImplementation(async () => new Response("{}", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const api = new ApiClient("https://api.test");
  await expect(api.getMe()).rejects.toThrow();
  await expect(api.getDocumentAccess("doc", { workspaceId: "ws" })).rejects.toThrow();
  await expect(api.getDocumentContent("doc", { workspaceId: "ws", editorId: "actor" })).rejects.toThrow();
  expect(fetch.mock.calls.map(([, init]) => init.cache)).toEqual(["no-store", "no-store", "no-store"]);
});

it("preserves scoped content decoding and closes safe timing intervals on malformed responses", async () => {
  performance.mark("multica-document-diagnostics-enabled");
  const content = { title: "Private title", body: "Private body", version: 1, document_revision: 1, source_hash: "a".repeat(64) };
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(content))).mockResolvedValueOnce(new Response("invalid json"));
  vi.stubGlobal("fetch", fetch);
  const api = new ApiClient("https://api.test");
  expect(await api.getDocumentContent("doc", { workspaceId: "workspace" })).toMatchObject(content);
  expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("X-Workspace-ID")).toBe("workspace");
  await expect(api.getDocumentContent("doc", { workspaceId: "workspace" })).rejects.toThrow();
  expect(performance.getEntriesByName("multica-document:body-read-json", "measure")).toHaveLength(2);
  expect(performance.getEntriesByName("multica-document:content-fetch-decode", "measure")).toHaveLength(2);
  expect(performance.getEntriesByName("multica-document:content-ready", "mark")).toHaveLength(1);
  expect(JSON.stringify(performance.getEntriesByType("measure"))).not.toContain("Private");
});
