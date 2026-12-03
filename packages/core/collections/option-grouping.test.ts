// @vitest-environment node
import { expect, it } from "vitest";
import { moveCollectionOptionGroup } from "./option-grouping";

it("moves only the source membership, retains other options and deduplicates the target", () => {
  expect(moveCollectionOptionGroup(["a", "b", "c"], "a", "b")).toEqual(["b", "c"]);
  expect(moveCollectionOptionGroup(["a", "c"], "a", "b")).toEqual(["c", "b"]);
  expect(moveCollectionOptionGroup(undefined, "__none__", "b")).toEqual(["b"]);
  expect(moveCollectionOptionGroup(["a", "b"], "a", "__none__")).toBeNull();
});
