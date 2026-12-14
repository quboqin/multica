// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { issueKeys } from "@/data/queries/issue-keys";
import { documentKeys } from "@/data/queries/resources";
import { useResourcesRealtime } from "./use-resources-realtime";

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
const listeners = new Map<string, (event: { document_id: string }) => void>();
vi.mock("@/data/api", () => ({ api: {} }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => qc,
}));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: (ws: unknown, workspace: string) => void) =>
    setup({
      on: (name: string, handler: (event: { document_id: string }) => void) =>
        listeners.set(name, handler),
      onReconnect: vi.fn(),
    }, "workspace"),
}));

it("refreshes attachments on regrant after missing changes while access was revoked", async () => {
  const files = issueKeys.attachments("workspace", "doc");
  const other = issueKeys.attachments("workspace", "other");
  const access = documentKeys.access("workspace", "doc");
  qc.setQueryData(files, ["original"]);
  qc.setQueryData(other, ["unrelated"]);
  qc.setQueryData(access, 1);
  const loadFiles = vi.fn<() => Promise<string[]>>()
    .mockRejectedValueOnce(new Error("not found"))
    .mockResolvedValueOnce(["new"]);
  const loadAccess = vi.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(3);
  const stopFiles = new QueryObserver(qc, { queryKey: files, queryFn: loadFiles }).subscribe(() => {});
  const stopAccess = new QueryObserver(qc, { queryKey: access, queryFn: loadAccess }).subscribe(() => {});
  try {
    useResourcesRealtime();
    const change = listeners.get("document:access_changed")!;
    change({ document_id: "doc" });
    expect(qc.getQueryData(files)).toBeUndefined();
    await vi.waitFor(() => expect(qc.getQueryState(files)?.status).toBe("error"));

    change({ document_id: "doc" });
    await vi.waitFor(() => expect(qc.getQueryData(files)).toEqual(["new"]));
    expect(loadAccess).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(access)).toBe(3);
    expect(qc.getQueryData(other)).toEqual(["unrelated"]);
    expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
  } finally {
    stopFiles();
    stopAccess();
    qc.clear();
    listeners.clear();
  }
});
