import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { updateDocumentReading, useDocumentReading } from "@multica/core/documents/reading";
import { ensureDocumentHeadingIds, documentHeadings } from "@multica/core/documents/headings";
import { DocumentReadingSurface, revealDocumentTarget } from "./document-reading-surface";
vi.mock("@multica/core/documents/headings", { spy: true });
vi.mock("../i18n", async () => {
  const bundle = (await import("../locales/en/issues.json")).default;
  return { useT: () => ({ t: (select: (value: typeof bundle) => string, values: Record<string, string> = {}) => select(bundle).replace(/{{(\w+)}}/g, (_, key) => String(values[key] ?? "")) }) };
});
it("keeps readonly DOM, reveals a nested search result, and restores folds on Escape", async () => {
  useDocumentReading.setState({ views: {} });
  const source = ensureDocumentHeadingIds("# First\n\n## Child\n\nNeedle\n\n# Last");
  const [first, child, last] = documentHeadings(source);
  const content = <div data-rich-content=""><h1 data-document-heading-id={first!.id}>First</h1><h2 data-document-heading-id={child!.id}>Child</h2><p>Needle</p><h1 data-document-heading-id={last!.id}>Last</h1></div>;
  const { container } = render(<DocumentReadingSurface scope="reader" body={source} readOnly>{content}</DocumentReadingSurface>);
  fireEvent.click(screen.getByRole("button", { name: "Collapse all sections" }));
  expect(container.querySelectorAll("[data-document-section-hidden]")).toHaveLength(2);
  fireEvent.change(screen.getByRole("textbox", { name: "Find in document" }), { target: { value: "needle" } });
  await waitFor(() => expect(container.querySelector("[data-document-search-active]")?.textContent).toBe("Needle"));
  expect(container.querySelectorAll("[data-document-section-hidden]")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Collapse all sections" })).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Find in document" }), { key: "Escape" });
  expect(container.querySelectorAll("[data-document-section-hidden]")).toHaveLength(2);
  expect(screen.getByText("Needle")).toBeInTheDocument();
  act(() => updateDocumentReading("other-document", { collapsed: [] }));
  expect(container.querySelectorAll("[data-document-section-hidden]")).toHaveLength(2);
  act(() => revealDocumentTarget(screen.getByText("Needle")));
  expect(container.querySelectorAll("[data-document-section-hidden]")).toHaveLength(0);
  expect(useDocumentReading.getState().views.reader?.collapsed).toEqual([last!.id]);
});

it("does not reparse unchanged source on search or fold updates", () => {
  useDocumentReading.setState({ views: {} });
  const source = ensureDocumentHeadingIds("# Section\n\nNeedle");
  const [heading] = documentHeadings(source);
  const children = <div data-rich-content=""><h1 data-document-heading-id={heading!.id}>Section</h1><p>Needle</p></div>;
  const { rerender } = render(<DocumentReadingSurface scope="memo" body={source} readOnly>{children}</DocumentReadingSurface>);
  vi.mocked(documentHeadings).mockClear();
  act(() => updateDocumentReading("memo", { collapsed: [heading!.id!] }));
  act(() => updateDocumentReading("memo", { query: "needle", match: 0 }));
  expect(documentHeadings).not.toHaveBeenCalled();
  rerender(<DocumentReadingSurface scope="memo" body={source.replace("Section", "Renamed")} readOnly>{children}</DocumentReadingSurface>);
  expect(documentHeadings).toHaveBeenCalledTimes(1);
});

it("uses the editing owner's derived headings without parsing a second source", () => {
  const body = ensureDocumentHeadingIds("# Shared section");
  const headings = documentHeadings(body);
  vi.mocked(documentHeadings).mockClear();
  render(<DocumentReadingSurface scope="shared" body={body} headings={headings} readOnly={false}><p>Content</p></DocumentReadingSurface>);
  expect(documentHeadings).not.toHaveBeenCalled();
});
