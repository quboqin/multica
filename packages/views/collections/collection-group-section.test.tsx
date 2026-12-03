import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { collectionGroups, reorderCollectionGroups } from "./collection-grouping";
import { CollectionGroupSection } from "./collection-group-section";

vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "" }) }));

const field: CollectionField = {
  id: "device", name: "Device", type: "select", position: 0,
  config: { options: [
    { id: "a", name: "Watch", color: "#000000" },
    { id: "b", name: "Phone", color: "#000000" },
  ] },
};
afterEach(cleanup);

describe("manual collection group order", () => {
  it("retains empty groups and appends new keys while ignoring deleted and duplicate keys", () => {
    expect(collectionGroups(field, [{ key: "unknown", count: 3 }], ["b", "gone", "b", "__none__"]).map((group) => group.key))
      .toEqual(["b", "__none__", "a", "unknown"]);
    expect(reorderCollectionGroups(["a", "b", "__none__"], "b", "a", "before")).toEqual(["b", "a", "__none__"]);
    expect(reorderCollectionGroups(["a", "b", "__none__"], "a", "__none__", "after")).toEqual(["b", "__none__", "a"]);
    expect(reorderCollectionGroups(["a", "b"], "gone", "a", "before")).toEqual(["a", "b"]);
  });

  it("supports handle dragging and keyboard moves without accepting record drags", () => {
    const onReorder = vi.fn();
    renderWithI18n(<CollectionGroupSection field={field} group={{ key: "b", count: 1 }} keys={["a", "b"]} onReorder={onReorder}>Rows</CollectionGroupSection>);
    const handle = screen.getByRole("button", { name: "Move group Phone" });
    fireEvent.keyDown(handle, { altKey: true, key: "ArrowUp" });
    expect(onReorder).toHaveBeenLastCalledWith("b", "a", "before");
    const setData = vi.fn();
    fireEvent.dragStart(handle, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("application/x-multica-collection-group", "b");
    fireEvent.drop(screen.getByRole("region"), { clientY: 0, dataTransfer: { types: ["text/plain"], getData: () => "a" } });
    expect(onReorder).toHaveBeenCalledTimes(1);
    fireEvent.drop(screen.getByRole("region"), { clientY: 0, dataTransfer: { types: ["application/x-multica-collection-group"], getData: () => "a" } });
    expect(onReorder).toHaveBeenLastCalledWith("a", "b", "after");
  });

  it("omits movement for read-only viewers", () => {
    renderWithI18n(<CollectionGroupSection field={field} group={{ key: "b", count: 1 }} keys={["a", "b"]}>Rows</CollectionGroupSection>);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

it("shows catalog options separately without duplicating a group and keeps ordering separate from combinations", async () => {
  const { collectionGroupValue, collectionGroupOrderKey } = await import("./collection-grouping");
  const multi = { ...field, type: "multi_select" };
  const groups = collectionGroups(multi, [{ key: "a", count: 2 }, { key: "b", count: 1 }], ["b", "a"], true);
  expect(groups.map((group) => group.key)).toEqual(["b", "a", "__none__"]);
  expect(collectionGroupValue(multi, "a")).toEqual(["a"]);
  expect(collectionGroupValue(multi, 'value:["a","b"]')).toEqual(["a", "b"]);
  expect(collectionGroupOrderKey(multi, "values")).toBe("device");
  expect(collectionGroupOrderKey(multi, "options")).toBe("device:options");
  renderWithI18n(<CollectionGroupSection field={multi} group={{ key: "a", count: 2 }} keys={["a", "b"]}>Rows</CollectionGroupSection>);
  expect(screen.getByRole("region", { name: "Watch" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Watch 2" })).toBeVisible();
});
