// @vitest-environment node
import { expect, it } from "vitest";
import { parseDataViewPreferences } from "./preferences";

it("reads group ordering from saved views and discards malformed keys", () => {
  expect(parseDataViewPreferences({ groupOrder: { device: ["phone", null, 4, "watch"], stage: false } }).groupOrder)
    .toEqual({ device: ["phone", "watch"], stage: [] });
  expect(parseDataViewPreferences({ groupOrder: [] }).groupOrder).toEqual({});
  expect(parseDataViewPreferences({}).groupOrder).toEqual({});
});
