// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { relationFilterSelectionOptions, relationFilterTargetsOptions } from "./relation-filter";

const api = vi.hoisted(() => ({ listCollectionRecords: vi.fn(), searchIssues: vi.fn(), getIssue: vi.fn() }));
vi.mock("../api", () => ({ api }));
afterEach(() => vi.resetAllMocks());

it("searches and resolves saved record targets in the selected table and workspace", async () => {
  api.listCollectionRecords.mockResolvedValueOnce({ records: [{ id: "match", title: "Example North" }] }).mockResolvedValueOnce({ records: [{ id: "saved", title: "Example South" }] });
  const target = { to_type: "record", collection_id: "directory" };
  const signal = new AbortController().signal;
  const search = relationFilterTargetsOptions("ws", target, "North");
  expect(search.queryKey).toContain("ws");
  expect(await search.queryFn!({ signal } as never)).toEqual([{ id: "match", title: "Example North" }]);
  expect(api.listCollectionRecords).toHaveBeenNthCalledWith(1, "directory", { search: "North" }, null, signal, "ws");
  const selection = relationFilterSelectionOptions("ws", target, "saved");
  expect(await selection.queryFn!({ signal } as never)).toEqual({ id: "saved", title: "Example South" });
  expect(api.listCollectionRecords).toHaveBeenNthCalledWith(2, "directory", { record_id: "saved" }, null, signal, "ws");
});

it("pins task searches and selected task reads to the workspace, including closed tasks", async () => {
  api.searchIssues.mockResolvedValue({ issues: [{ id: "task", title: "Example task", identifier: "EX-1" }] });
  api.getIssue.mockResolvedValue({ id: "task", title: "Example task", identifier: "EX-1" });
  const signal = new AbortController().signal;
  const target = { to_type: "issue" };
  const search = relationFilterTargetsOptions("ws", target, "Example");
  expect(await search.queryFn!({ signal } as never)).toEqual([{ id: "task", title: "Example task", identifier: "EX-1" }]);
  expect(api.searchIssues).toHaveBeenCalledWith(expect.objectContaining({ q: "Example", kind: "task", include_closed: true, workspaceId: "ws", signal }));
  await relationFilterSelectionOptions("ws", target, "task").queryFn!({ signal } as never);
  expect(api.getIssue).toHaveBeenCalledWith("task", { signal, workspaceId: "ws" });
});

it("disables incomplete targets and treats a deleted saved record as unavailable", async () => {
  expect(relationFilterTargetsOptions("ws", undefined, "").enabled).toBe(false);
  expect(relationFilterTargetsOptions("ws", { to_type: "issue" }, "").enabled).toBe(false);
  expect(relationFilterTargetsOptions("ws", { to_type: "record" }, "").enabled).toBe(false);
  expect(relationFilterSelectionOptions("", { to_type: "issue" }, "task").enabled).toBe(false);
  api.listCollectionRecords.mockResolvedValue({ records: [] });
  expect(await relationFilterSelectionOptions("ws", { to_type: "record", collection_id: "directory" }, "deleted").queryFn!({ signal: new AbortController().signal } as never)).toBeNull();
});
