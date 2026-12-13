import { useState } from "react";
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
