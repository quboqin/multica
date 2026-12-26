import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import { DocumentExport } from "./document-export";
const run = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { id: "alice" } }));
vi.mock("./export/run", () => ({ exportSavedDocument: run }));
vi.mock("../editor/utils/mermaid-export", () => ({ downloadBlob: download }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (select: (s: typeof auth) => unknown) => select(auth),
    { getState: () => auth },
  ),
}));
beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { id: "alice" };
});
afterEach(cleanup);
async function mount(canRead = () => true) {
  const view = renderWithI18n(
    <DocumentExport documentId="doc" workspaceId="ws" canRead={canRead} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Export document" }));
  await screen.findByRole("button", { name: "DOCX" });
  return view;
}
it("checks the live session before fetching and again before handing off a file", async () => {
  let allowed = false;
  await mount(() => allowed);
  const button = screen.getByRole("button", { name: "DOCX" });
  fireEvent.click(button);
  expect(button).toBeEnabled();
  expect(run).not.toHaveBeenCalled();
  allowed = true;
  run.mockImplementationOnce(async () => {
    allowed = false;
    return { blob: new Blob(["private"]), filename: "saved.docx" };
  });
  fireEvent.click(button);
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(button).toBeEnabled());
  expect(download).not.toHaveBeenCalled();
});
it("downloads only after success and keeps failure retryable", async () => {
  run
    .mockRejectedValueOnce(new Error("conversion failed"))
    .mockResolvedValueOnce({ blob: new Blob(["ok"]), filename: "saved.docx" });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "DOCX" }));
  await screen.findByRole("alert");
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "DOCX" }));
  await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
});
it("cancels on unmount and ignores a late response after account change", async () => {
  let resolve!: (v: unknown) => void;
  run.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = await mount();
  fireEvent.click(screen.getByRole("button", { name: "PDF" }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const signal = run.mock.calls[0]![3] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  auth.user = { id: "bob" };
  await act(async () =>
    resolve({ blob: new Blob(["private"]), filename: "private.pdf" }),
  );
  expect(download).not.toHaveBeenCalled();
});
it("cancels a pending export without closing or clearing document drafts", async () => {
  run.mockImplementation(() => new Promise(() => {}));
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Markdown ZIP" }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const signal = run.mock.calls[0]![3] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "DOCX" })).toBeEnabled();
  expect(download).not.toHaveBeenCalled();
});
