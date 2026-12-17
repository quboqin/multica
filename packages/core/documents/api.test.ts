// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../api/client";
afterEach(() => vi.unstubAllGlobals());
it("accepts only a document copy in the requested workspace", async () => {
  const issue = {
    id: "copy", workspace_id: "ws", kind: "doc", number: 1, identifier: "DOC-1", title: "Copy",
    description: "draft", status: "draft", priority: "none", assignee_type: null, assignee_id: null,
    creator_type: "member", creator_id: "user", parent_issue_id: null, project_id: null, position: 0,
    stage: null, start_date: null, due_date: null, metadata: {}, properties: {},
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(response(issue))
    .mockResolvedValueOnce(response({ ...issue, workspace_id: "other" }))
    .mockResolvedValueOnce(response({ ...issue, kind: "task" }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  const input = { mutation_id: crypto.randomUUID(), source_version: 1, title: "Copy", body: "draft", document_format: 0 };
  await expect(client.copyDocument("doc", input, "ws", "alice")).resolves.toMatchObject(issue);
  await expect(client.copyDocument("doc", input, "ws", "alice")).rejects.toThrow("Invalid document copy response");
  await expect(client.copyDocument("doc", input, "ws", "alice")).rejects.toThrow("Invalid document copy response");
  expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body)).toEqual(input);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Document-Editor-ID")).toBe("alice");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Workspace-ID")).toBe("ws");
});
const response = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
it("fails closed on malformed sharing and history responses", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() =>
      Promise.resolve(
        response({
          can_edit: "true",
          can_manage: "true",
          versions: "invalid",
        }),
      ),
    ),
  );
  const client = new ApiClient("https://example.test");
  await expect(
    client.getDocumentAccess("doc", { workspaceId: "ws" }),
  ).rejects.toThrow("Invalid document sharing");
  await expect(client.listDocumentVersions("doc", "ws")).rejects.toThrow(
    "Invalid document versions",
  );
  await expect(client.getDocumentVersion("doc", 1, "ws")).rejects.toThrow(
    "Invalid document version",
  );
  await expect(client.copyDocument("doc", { mutation_id: crypto.randomUUID(), source_version: 1, title: "Copy", body: "draft", document_format: 0 }, "ws", "alice")).rejects.toThrow("Invalid document copy response");
});

it("validates document snapshots and preserves unknown format versions", async () => {
  const snapshot = { title: "Doc", body: "source", version: 3, document_revision: 2, source_hash: "a".repeat(64) };
  const fetch = vi.fn()
    .mockResolvedValueOnce(response(snapshot))
    .mockResolvedValueOnce(response({ ...snapshot, document_format: 27, supported_format_versions: [0, 1, 27] }))
    .mockResolvedValueOnce(response({ ...snapshot, document_format: "broken", supported_format_versions: "broken" }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  expect(await client.getDocumentContent("doc", { workspaceId: "ws" })).toMatchObject({
    document_format: 0, supported_format_versions: [], merged: false,
  });
  expect(await client.getDocumentContent("doc", { workspaceId: "ws" })).toMatchObject({ document_format: 27 });
  expect(await client.getDocumentContent("doc", { workspaceId: "ws" })).toMatchObject({
    document_format: -1, supported_format_versions: [],
  });
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Workspace-ID")).toBe("ws");
});

it.each([
  {},
  { title: "Doc", body: 12, version: 1, document_revision: 1, source_hash: "a".repeat(64) },
  { title: "Doc", body: "source", version: 0, document_revision: 1, source_hash: "a".repeat(64) },
  { title: "Doc", body: "source", version: 1, document_revision: 1, source_hash: "invalid" },
])("never confirms malformed saved content: %j", async (invalid) => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(response(invalid))));
  const client = new ApiClient("https://example.test");
  await expect(client.getDocumentContent("doc", { workspaceId: "ws" })).rejects.toThrow("Invalid document content");
  await expect(client.commitDocumentContent("doc", {
    mutation_id: "mutation", base_version: 1, expected_document_revision: 1, body: "draft", document_format: 0,
  }, "ws", "alice")).rejects.toThrow("Invalid document content");
});

it("sends the same mutation identity and source without silently retrying a conflict", async () => {
  const input = { mutation_id: "mutation", base_version: 1, expected_document_revision: 1, body: "draft", document_format: 0, require_current_version: true };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    code: "document_conflict", current_version: 2, conflicts: [{ block_id: "block", path: "/cells/a/value" }],
  }), { status: 409, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(new ApiClient("https://example.test").commitDocumentContent("doc", input, "ws", "alice")).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual(input);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Document-Editor-ID")).toBe("alice");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Workspace-ID")).toBe("ws");
});
it("defaults omitted permissions to false and sends the sharing revision", async () => {
  const fetch = vi
    .fn()
    .mockImplementation(() =>
      Promise.resolve(
        response({ owner_id: "owner", scope: "private", revision: 2 }),
      ),
    );
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");
  const access = await client.getDocumentAccess("doc", { workspaceId: "ws" });
  expect(access).toMatchObject({
    can_edit: false,
    can_manage: false,
    scope_role: "view",
    collaborators: [],
  });
  await client.updateDocumentAccess(
    "doc",
    {
      scope: "workspace",
      scope_role: "edit",
      project_id: null,
      collaborators: [],
      expected_revision: 2,
    },
    "ws",
  );
  expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toMatchObject({
    scope_role: "edit",
    expected_revision: 2,
  });
  expect(
    new Headers(fetch.mock.calls[1]![1].headers).get("X-Workspace-ID"),
  ).toBe("ws");
});
