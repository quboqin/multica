import { WebDocumentContext } from "@multica/core/documents/session";
import { useContext, useState } from "react";
import { ApiError } from "@multica/core/api";

// Query can retain the last successful response during consecutive failures.
// A transient failure after a denial does not authorize the retained snapshot.
export function useDocumentReadDenied(error: unknown) {
  const [denied, setDenied] = useState(false);
  const next = error != null && (denied || (
    error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)
  ));
  if (next !== denied) setDenied(next);
  return next;
}

// Both the document shell and the embedded issue detail observe access.
// Keep an interrupted refetch from unmounting an already verified editor.
// A cold open, a prior denial or any HTTP error must still fail closed.
export function useDocumentAccessError(id: string, query: {
  isError: boolean; isRefetchError: boolean; error: unknown;
}) {
  const session = useContext(WebDocumentContext);
  const denied = useDocumentReadDenied(query.error);
  const interrupted = navigator.onLine === false && query.isRefetchError && query.error instanceof TypeError &&
    !denied && session?.canOpen(id);
  return { denied, unavailable: query.isError && !interrupted };
}
