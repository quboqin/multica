// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildDocumentUpdate,
  editableFieldValue,
  isUnsupportedDocument,
} from "./resource-edits";

describe("resource edit payloads", () => {
  it.each([
    [{}, false],
    [{ description: "# Plain\n\n```multica-sheet\nexample\n```" }, false],
    [{ description: "```\n<!-- multica-document:1 -->\n```" }, false],
    [{ document_format: 1, description: "text" }, true],
    [{ document_format: 99 }, true],
    [{ document_format: -1 }, true],
    [
      {
        document_format: 0,
        description: " \n<!-- multica-document:1 -->\nsource",
      },
      true,
    ],
    [{ description: "<!-- multica-document:99 -->\nsource" }, true],
    [{ description: "<!-- multica-document:unknown -->\nsource" }, true],
  ])(
    "protects unsupported source without requiring a new server field: %j",
    (document, blocked) => {
      expect(isUnsupportedDocument(document)).toBe(blocked);
    },
  );

  it.each(["base", "draft"])(
    "refuses to serialize structured %s, preserving its bytes",
    (side) => {
      const source =
        "<!-- multica-document:1 -->\nunknown 90071992547409931234";
      const base = {
        title: "Title",
        body: side === "base" ? source : "plain",
        revision: 4,
      };
      expect(() =>
        buildDocumentUpdate(base, "Title", side === "draft" ? source : "plain"),
      ).toThrow();
      expect(base.body).toBe(side === "base" ? source : "plain");
    },
  );
  it("sends both adopted text baselines and the document revision", () => {
    expect(
      buildDocumentUpdate(
        { title: "Before", body: "Old", revision: 4 },
        " After ",
        "New",
      ),
    ).toEqual({
      title: "After",
      title_base: "Before",
      description: "New",
      description_base: "Old",
      expected_document_revision: 4,
    });
  });

  it("converts basic collection values without sending invalid numbers", () => {
    expect(editableFieldValue("number", "12.5")).toBe(12.5);
    expect(editableFieldValue("number", "oops")).toBeUndefined();
    expect(editableFieldValue("number", "")).toBeNull();
    expect(editableFieldValue("text", "hello")).toBe("hello");
    expect(editableFieldValue("formula", "x")).toBeUndefined();
  });
});
