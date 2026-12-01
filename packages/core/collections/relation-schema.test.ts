// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CollectionFieldSchema } from "./schema";

describe("reciprocal relation response compatibility", () => {
  const field = { id: "f", name: "Customer", type: "relation" };
  it("preserves a paired field without dropping older or malformed optional metadata", () => {
    for (const [value, expected] of [["reverse", "reverse"], [undefined, undefined], [42, undefined]] as const) {
      const result = CollectionFieldSchema.parse({ ...field, config: { relation: { to_type: "record", collection_id: "target", reciprocal_field_id: value } } });
      expect(result.config.relation).toEqual({ to_type: "record", collection_id: "target", reciprocal_field_id: expected });
    }
    expect(CollectionFieldSchema.parse(field).config.relation).toBeUndefined();
  });
});
