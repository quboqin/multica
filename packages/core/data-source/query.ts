import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** A server event invalidates the read already in flight as well as cached data. */
export async function refreshDataSource(
  client: QueryClient,
  queryKey: QueryKey,
): Promise<void> {
  // TanStack cancels synchronously. Start the replacement in the same turn so
  // callers awaiting the superseded read can follow the new request.
  await Promise.all([
    client.cancelQueries({ queryKey }),
    client.invalidateQueries({ queryKey }),
  ]);
}
