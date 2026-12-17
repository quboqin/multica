// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { AttachmentSchema } from "@/data/schemas";
import { documentImageOptions } from "@/data/queries/issues";
import { QueryClient } from "@tanstack/react-query";
import { DocumentImage } from "./document-image";
import { MarkdownImage } from "./markdown-image";

const state = vi.hoisted(() => ({
  open: vi.fn(),
  getAttachment: vi.fn(),
  refetch: vi.fn(),
  unmount: () => {},
}));
vi.mock("@/data/api", () => ({ api: { getAttachment: state.getAttachment } }));
vi.mock("react-native", () => ({ Pressable: "Pressable" }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useRef: (current: boolean) => ({ current }),
  useEffect: (setup: () => () => void) => { state.unmount = setup(); },
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: () => ({ data: "/inline", refetch: state.refetch }),
}));
vi.mock("./lightbox-provider", () => ({ useLightbox: () => ({ open: state.open }) }));
vi.mock("./markdown-image", () => ({ MarkdownImage: () => null }));

const id = "11111111-1111-4111-8111-111111111111";
const path = `/api/attachments/${id}/download`;
const file = AttachmentSchema.parse({
  id, issue_id: "doc", workspace_id: "ws", filename: "chart.png", url: path, download_url: path,
});
const props = { documentId: "doc", uri: path, attachments: [file] };

beforeEach(() => vi.resetAllMocks());

it("limits the lookup to the document's proxy attachments", () => {
  expect(DocumentImage({ ...props, uri: "https://example.org/external.png" }).type).toBe(MarkdownImage);
  expect(DocumentImage({ ...props, documentId: "other" }).type).toBe(MarkdownImage);
  const direct = { ...file, download_url: "https://example.org/image.png" };
  expect(DocumentImage({ ...props, attachments: [direct] }).type).toBe(MarkdownImage);
});

it("uses the inline field only for the requested document, workspace and attachment", async () => {
  const client = new QueryClient();
  const options = documentImageOptions("ws", "doc", id);
  const record = { ...file, download_url: "/inline", attachment_download_url: "/save" };
  state.getAttachment.mockResolvedValueOnce(record);
  await expect(client.fetchQuery(options)).resolves.toBe("/inline");
  expect(state.getAttachment).toHaveBeenCalledWith(id, { signal: expect.any(AbortSignal) });
  for (const mismatch of [{ id: "other" }, { workspace_id: "other" }, { issue_id: "other" }]) {
    state.getAttachment.mockResolvedValueOnce({ ...record, ...mismatch });
    await expect(client.fetchQuery(options)).resolves.toBeNull();
  }
  client.clear();
});

it("refreshes on tap and never opens cached data on denial, cancellation or unmount", async () => {
  const node = DocumentImage(props);
  const image = node.type(node.props);
  expect(image.type).toBe(MarkdownImage);
  expect(image.props.uri).toBe("/inline");
  state.refetch.mockResolvedValueOnce({ isSuccess: true, data: "https://example.org/fresh" });
  await image.props.onOpenProtected();
  expect(state.open).toHaveBeenCalledExactlyOnceWith("https://example.org/fresh");

  state.refetch.mockResolvedValueOnce({ isSuccess: false, data: "/inline" });
  await image.props.onOpenProtected();
  state.refetch.mockRejectedValueOnce(new Error("cancelled"));
  await image.props.onOpenProtected();
  state.refetch.mockResolvedValueOnce({ isSuccess: true, data: "/late" });
  const pending = image.props.onOpenProtected();
  state.unmount();
  await pending;
  expect(state.open).toHaveBeenCalledTimes(1);
});
