import { expect, it } from "vitest";
import { documentAnchorRange, documentAnchorSelection } from "./document-anchor-range";
import type { DocumentAnchor } from "@multica/core/documents/anchors";

it("selects across inline formatting and checks context rather than stale offsets", () => {
  const root = document.createElement("div");
  root.innerHTML = '<button>quoted words</button><p>😀 prefix <strong>quoted</strong> <em>words</em> suffix</p>';
  const anchor: Extract<DocumentAnchor, { kind: "text" }> = { kind: "text", block_id: "id", base_version: 1, quote: "quoted words", target: { start: 0, end: 12, prefix: "prefix ", suffix: " suffix" } };
  expect(documentAnchorRange(root, anchor)?.toString()).toBe("quoted words");
  root.innerHTML += '<p>prefix quoted words suffix</p>';
  expect(documentAnchorRange(root, anchor)).toBeNull();
  root.innerHTML = '<p>other content</p>';
  expect(documentAnchorRange(root, anchor)).toBeNull();
});

it("captures the actual second occurrence with context across formatting", () => {
  const root = document.createElement("div");
  root.innerHTML = "<p>first same last <strong>same</strong> end</p>";
  const range = document.createRange(); range.selectNodeContents(root.querySelector("strong")!);
  expect(documentAnchorSelection(root, range)).toEqual({ quote: "same", prefix: "first same last ", suffix: " end" });
});
