/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { setApiInstance } from "../api";
import type { ApiClient } from "../api/client";
import type { IssueView, IssueViewPreference } from "../api/schemas";
import { createQueryClient } from "../query-client";
import { issueViewEverywhereOptions } from "./queries";
import { BUILTIN_VIEW_KEYS, builtinViewItemId, useSidebarViews } from "./sidebar-views";

const preference = (order: string[], updated_at = "2026-10-30T00:00:00Z"): IssueViewPreference => ({
  scope_type: "sidebar",
  scope_id: null,
  updated_at,
  prefs: { hidden: [], order },
});

describe("useSidebarViews writes", () => {
  let qc: QueryClient;
  let putIssueViewPreference: ReturnType<typeof vi.fn>;

  function setup(saved: IssueViewPreference) {
    putIssueViewPreference = vi.fn(async (body: { prefs: { order: string[] } }) => preference(body.prefs.order));
    setApiInstance({
      getIssueViewPreference: vi.fn(async () => saved),
      // Saved views never arrive: the directory is still loading.
      listIssueViews: vi.fn(() => new Promise(() => {})),
      listPins: vi.fn(async () => []),
      putIssueViewPreference,
    } as unknown as ApiClient);
    return renderHook(() => useSidebarViews("ws-1", "me"), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
  }

  beforeEach(() => {
    qc = createQueryClient();
  });

  afterEach(() => {
    qc.clear();
    vi.restoreAllMocks();
  });

  it("keeps starred views that have not loaded when unstarring a built-in", async () => {
    const { result } = setup(preference(["builtin:my_work", "view:a", "builtin:all_issues", "view:b"]));
    await waitFor(() => expect(result.current.isStarred("view:a")).toBe(true));
    expect(result.current.viewsPending).toBe(true);

    act(() => result.current.unstar("builtin:all_issues"));

    await waitFor(() => expect(putIssueViewPreference).toHaveBeenCalledTimes(1));
    expect(putIssueViewPreference.mock.calls[0]![0].prefs.order).toEqual([
      "builtin:my_work",
      "view:a",
      "builtin:snoozed",
      "view:b",
    ]);
  });

  it("remembers a removed Snoozed so it is not added back", async () => {
    const { result } = setup(preference(["builtin:subscribed", "view:a"]));
    await waitFor(() => expect(result.current.isStarred("view:a")).toBe(true));
    expect(result.current.isStarred("builtin:snoozed")).toBe(true);

    act(() => result.current.unstar("builtin:snoozed"));

    await waitFor(() => expect(putIssueViewPreference).toHaveBeenCalledTimes(1));
    expect(putIssueViewPreference.mock.calls[0]![0].prefs).toEqual({
      hidden: ["builtin:snoozed"],
      order: ["builtin:subscribed", "view:a"],
    });
  });

  it("does not write a default order before the views behind it have loaded", async () => {
    const { result } = setup(preference([], ""));
    await waitFor(() => expect(result.current.isStarred("builtin:all_issues")).toBe(true));

    act(() => result.current.unstar("builtin:all_issues"));
    act(() => result.current.star("view:a"));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(putIssueViewPreference).not.toHaveBeenCalled();
  });
});


describe("useSidebarViews built-in projection", () => {
  let qc: QueryClient;
  beforeEach(() => { qc = createQueryClient(); });
  afterEach(() => { qc.clear(); vi.restoreAllMocks(); });

  it.each([false, true])("preserves saved views and pins with stored order=%s across refresh and edits", async (hasOrder) => {
    const views: IssueView[] = [
      { id: "task", name: "All issues", collection_id: null },
      { id: "table-a", name: "VPS", collection_id: "collection-a" },
      { id: "table-b", name: "My work", collection_id: "collection-b" },
    ].map((fields) => ({
      ...fields, owner_id: "me", workspace_id: "ws-1", scope_type: "workspace", scope_id: null,
      scope_variant: null, visibility: "private", definition_version: 1, query: {}, display: {},
      revision: 1, created_at: "", updated_at: "",
    }));
    const pins = [{ item_type: "view", item_id: "table-b" }, { item_type: "view", item_id: "shared" }];
    const stored = ["view:table-a", "builtin:my_work", "view:task", "builtin:all_issues", "view:table-b", "view:shared"];
    let saved = hasOrder ? preference(stored) : preference([], "");
    const put = vi.fn(async (body: { prefs: IssueViewPreference["prefs"] }) => {
      saved = { ...preference(body.prefs.order), prefs: body.prefs };
      return saved;
    });
    const deletePin = vi.fn();
    const deleteIssueView = vi.fn();
    setApiInstance({
      getIssueViewPreference: vi.fn(async () => saved),
      listIssueViews: vi.fn(async () => views), listPins: vi.fn(async () => pins),
      putIssueViewPreference: put, deletePin, deleteIssueView,
    } as unknown as ApiClient);
    const { result } = renderHook(() => useSidebarViews("ws-1", "me"), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.viewsPending).toBe(false));
    const expected = hasOrder
      ? ["builtin:my_work", "builtin:all_issues", "builtin:snoozed"]
      : BUILTIN_VIEW_KEYS.map(builtinViewItemId);
    await waitFor(() => expect(result.current.items.map((item) => item.id)).toEqual(expected));
    expect(qc.getQueryData(issueViewEverywhereOptions("ws-1").queryKey)).toEqual(views);
    expect(put).not.toHaveBeenCalled();

    await act(async () => { await qc.invalidateQueries(); });
    expect(result.current.items.map((item) => item.id)).toEqual(expected);
    expect(put).not.toHaveBeenCalled();

    act(() => result.current.reorder([...expected].reverse()));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.items.map((item) => item.id)).toEqual([...expected].reverse()));
    const original = hasOrder ? [...stored.slice(0, 4), "builtin:snoozed", ...stored.slice(4)] : [...expected, "view:task", "view:table-a", "view:table-b", "view:shared"];
    original.forEach((id, index) => {
      if (id.startsWith("view:")) expect(saved.prefs.order[index]).toBe(id);
    });

    act(() => result.current.unstar("builtin:my_work"));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.items.some((item) => item.key === "my_work")).toBe(false));
    act(() => result.current.star("builtin:my_work"));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(3));
    await act(async () => { await qc.invalidateQueries(); });
    expect(result.current.items.map((item) => item.id)).toEqual([...expected].reverse().filter((id) => id !== "builtin:my_work").concat("builtin:my_work"));
    expect(saved.prefs.order.filter((id) => id.startsWith("view:"))).toEqual(original.filter((id) => id.startsWith("view:")));
    expect(deletePin).not.toHaveBeenCalled();
    expect(deleteIssueView).not.toHaveBeenCalled();
  });
});
