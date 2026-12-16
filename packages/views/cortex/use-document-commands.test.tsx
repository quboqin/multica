import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { documentKeys } from "@multica/core/documents";
import { issueKeys } from "@multica/core/issues/queries";
import { useDocumentCommand } from "./use-document-commands";

it.each(["child", "move"])("defers stale %s reconciliation without refetching private data", async (kind) => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const target = kind === "child" ? "child" : "page";
  const detail = issueKeys.detail("ws", target);
  const tree = documentKeys.tree("ws");
  const history = ["documents", "ws", "versions", "page"];
  const read = vi.fn().mockResolvedValue([]);
  const observers = [tree, history].map((queryKey) =>
    new QueryObserver(client, { queryKey, queryFn: read, initialData: [] }).subscribe(() => {}));
  const { result } = renderHook(() => useDocumentCommand("ws"), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  let current = true;
  const run = vi.fn().mockImplementation(async () => {
    current = false;
    return { id: target, revision: 2 };
  });
  try {
    await result.current.mutateAsync({ run, current: () => current });
    expect(run).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(detail)).toBeUndefined();
    expect(client.getQueryState(tree)?.isInvalidated).toBe(true);
    expect(client.getQueryState(history)?.isInvalidated).toBe(false);
    expect(read).not.toHaveBeenCalled();
  } finally {
    observers.forEach(stop => stop());
    client.clear();
  }
});
