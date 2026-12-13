import { expect, it, vi } from "vitest";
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

it("checks a long selection once per text node and keeps 24 code points on each side", () => {
  const root = document.createElement("div");
  const prefix = "😀".repeat(30);
  const suffix = "🦊".repeat(30);
  root.innerHTML = "<p>earlier</p><p></p><p>later</p>";
  const node = document.createTextNode("x".repeat(4096) + prefix + "here" + suffix);
  root.children[1]!.append(node);
  const range = document.createRange();
  range.setStart(node, 4096 + prefix.length);
  range.setEnd(node, 4096 + prefix.length + 4);
  const point = vi.spyOn(range, "isPointInRange");
  const intersects = vi.spyOn(range, "intersectsNode");
  expect(documentAnchorSelection(root, range)).toEqual({ quote: "here", prefix: "😀".repeat(24), suffix: "🦊".repeat(24) });
  expect(point.mock.calls.length).toBe(0);
  expect(intersects.mock.calls.length).toBeLessThanOrEqual(3);
});

it("maps collapsed whitespace across text and block boundaries in both directions", () => {
  const root = document.createElement("div");
  root.innerHTML = '<p>  before   😀<strong>\t \n  中  文</strong><button>ignore</button></p><p><em> end</em>   after</p>';
  const first = root.firstElementChild!.firstChild!;
  const last = root.querySelector("em")!.firstChild!;
  const range = document.createRange();
  range.setStart(first, 8);
  range.setEnd(last, 4);
  const selected = documentAnchorSelection(root, range);
  expect(selected).toEqual({ quote: "😀 中 文 end", prefix: "before ", suffix: " after" });
  const located = documentAnchorRange(root, {
    kind: "text", block_id: "block", base_version: 1, quote: selected!.quote,
    target: { prefix: selected!.prefix, suffix: selected!.suffix, start: 0, end: 1 },
  });
  expect(located?.startContainer).toBe(first);
  expect(located?.startOffset).toBe(11);
  expect(located?.endContainer).toBe(last);
  expect(located?.endOffset).toBe(4);
});

it("clips element endpoints and rejects hidden or empty selections", () => {
  const root = document.createElement("div");
  root.innerHTML = "<p>before <i hidden>secret</i><b>picked</b> after</p>";
  const range = document.createRange();
  const p = root.firstElementChild!;
  range.setStart(p, 1);
  range.setEnd(p, 3);
  expect(documentAnchorSelection(root, range)).toEqual({ quote: "picked", prefix: "before ", suffix: " after" });
  range.selectNodeContents(root.querySelector("i")!);
  expect(documentAnchorSelection(root, range)).toBeNull();
  range.selectNodeContents(root.querySelector("b")!);
  range.collapse(true);
  expect(documentAnchorSelection(root, range)).toBeNull();
});
