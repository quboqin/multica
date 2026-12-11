// @vitest-environment node
import { beforeEach, expect, it } from "vitest";
import { documentReadingKey, emptyDocumentReading, getDocumentReading, resolveDocumentSections, revealDocumentSection, toggleDocumentSection, updateDocumentReading, useDocumentReading } from "./reading";

const units = [
  { id: "a", level: 1, text: "Same" }, { text: "Intro" },
  { id: "b", level: 2, text: "Child" }, { text: "Needle" },
  { id: "c", level: 1, text: "Same" }, { text: "Ending" },
];
beforeEach(() => useDocumentReading.setState({ views: {} }));
it("isolates column sections while inheriting the surrounding document section", () => {
  const units = [{ id: "outer", level: 1, text: "Outer" }, { text: "" },
    { id: "left", level: 1, text: "Left", scope: "col-left" }, { text: "Left body", scope: "col-left" },
    { text: "Right body", scope: "col-right" }, { id: "after", level: 1, text: "After" }, { text: "End" }];
  const state = { ...emptyDocumentReading, collapsed: ["outer", "left"] };
  expect(resolveDocumentSections(units, state).hidden).toEqual([false,true,true,true,true,false,false]);
  const found = resolveDocumentSections(units, { ...state, query: "Right body" });
  expect(found.hidden).toEqual([false,false,false,true,false,false,false]);
});
it("folds only descendants, across block boundaries, retaining nested preferences after a search", () => {
  const state = { ...emptyDocumentReading, collapsed: ["a", "b", "c"] };
  expect(resolveDocumentSections(units, state).hidden).toEqual([false, true, true, true, false, true]);
  const found = resolveDocumentSections(units, { ...state, query: "needle" });
  expect(found.hidden).toEqual([false, false, false, false, false, true]);
  expect(found.matches).toEqual([3]); expect(found.active).toBe(3);
  expect(resolveDocumentSections(units, { ...state, query: "" }).hidden).toEqual([false, true, true, true, false, true]);
  expect(state.collapsed).toEqual(["a", "b", "c"]);
});
it("keeps navigation during search temporary and reveals only the selected heading's ancestors", () => {
  const key = "navigation";
  updateDocumentReading(key, { collapsed: ["a", "b", "c"], query: "Ending" });
  revealDocumentSection(key, units, "b");
  expect(resolveDocumentSections(units, getDocumentReading(key)).hidden[2]).toBe(false);
  expect(getDocumentReading(key).collapsed).toEqual(["a", "b", "c"]);
  updateDocumentReading(key, { query: "" });
  expect(resolveDocumentSections(units, getDocumentReading(key)).hidden[2]).toBe(true);
  revealDocumentSection(key, units, "b");
  expect(getDocumentReading(key).collapsed).toEqual(["b", "c"]);
});
it("isolates actors, workspaces and documents and keeps query changes out of collapse preferences", () => {
  const keys = ["alice/ws/doc", "bob/ws/doc", "alice/other/doc", "alice/ws/other"].map((s) => {
    const [actorId, workspaceId, documentId] = s.split("/");
    return documentReadingKey({ actorId: actorId!, workspaceId: workspaceId!, documentId: documentId! });
  });
  toggleDocumentSection(keys[0]!, "a");
  updateDocumentReading(keys[0]!, { query: "needle" });
  toggleDocumentSection(keys[0]!, "b");
  expect(getDocumentReading(keys[0]!).collapsed).toEqual(["a"]);
  for (const key of keys.slice(1)) expect(getDocumentReading(key)).toEqual(emptyDocumentReading);
});
