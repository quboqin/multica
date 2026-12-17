import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import { DocumentPrintImage } from "./document-print-image";

const createURL = vi.fn(() => "blob:print-image"),
  revokeURL = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: createURL,
      revokeObjectURL: revokeURL,
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("removes stale output immediately and ignores a late render after changing source or unmounting", async () => {
  const first = vi.fn(async () => new Blob(["first"]));
  const view = renderWithI18n(
    <DocumentPrintImage create={first} label="Drawing" />,
  );
  expect(await screen.findByRole("img", { hidden: true })).toHaveAttribute(
    "src",
    "blob:print-image",
  );
  let resolve!: (blob: Blob) => void;
  const second = vi.fn(
    () =>
      new Promise<Blob>((done) => {
        resolve = done;
      }),
  );
  view.rerender(<DocumentPrintImage create={second} label="Drawing" />);
  expect(screen.queryByRole("img", { hidden: true })).toBeNull();
  expect(revokeURL).toHaveBeenCalledWith("blob:print-image");
  await waitFor(() => expect(second).toHaveBeenCalledOnce());
  view.unmount();
  await act(async () => resolve(new Blob(["late"])));
  expect(createURL).toHaveBeenCalledOnce();
});
it("shows a failed print projection instead of retaining an earlier image", async () => {
  renderWithI18n(
    <DocumentPrintImage
      create={async () => {
        throw new Error("missing image");
      }}
      label="Drawing"
    />,
  );
  expect(await screen.findByText(/Preview unavailable/)).toBeInTheDocument();
  expect(screen.queryByRole("img", { hidden: true })).toBeNull();
});
