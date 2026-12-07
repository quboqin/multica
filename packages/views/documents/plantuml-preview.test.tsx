import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderWithI18n } from "../test/i18n";
import { DocumentRenderContext } from "./document-render-context";
import { PlantUMLPreview } from "./plantuml-preview";

const api = vi.hoisted(() => ({ renderDocumentPlantUML: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "alice" } };
  return { useAuthStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) };
});
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

it("does not send non-document code to a renderer", () => {
  renderWithI18n(<PlantUMLPreview source="secret" />);
  expect(api.renderDocumentPlantUML).not.toHaveBeenCalled();
});

it("hides an old preview immediately on editing and preserves retry after a failure", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.renderDocumentPlantUML.mockResolvedValueOnce({ png: "b2xk", source_hash: "a".repeat(64) }).mockRejectedValueOnce(new Error("syntax"));
  const view = (source: string) => <QueryClientProvider client={client}><DocumentRenderContext.Provider value={{ documentId: "doc", workspaceId: "ws" }}><PlantUMLPreview source={source} /></DocumentRenderContext.Provider></QueryClientProvider>;
  const mounted = renderWithI18n(view("Alice -> Bob"));
  expect(await screen.findByRole("img", { name: "PlantUML" })).toHaveAttribute("src", "data:image/png;base64,b2xk");
  mounted.rerender(view("invalid"));
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(await screen.findByRole("alert")).toHaveTextContent("source is preserved");
  expect(api.renderDocumentPlantUML).toHaveBeenLastCalledWith("doc", "invalid", expect.objectContaining({ workspaceId: "ws", signal: expect.any(AbortSignal) }));
  api.renderDocumentPlantUML.mockResolvedValueOnce({ png: "bmV3", source_hash: "b".repeat(64) });
  fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,bmV3"));
});

it("retries a transient busy renderer without requiring another edit", async () => {
  const client = new QueryClient();
  api.renderDocumentPlantUML.mockRejectedValueOnce(Object.assign(new Error("busy"), { status: 503 })).mockResolvedValueOnce({ png: "b2s=", source_hash: "a".repeat(64) });
  renderWithI18n(<QueryClientProvider client={client}><DocumentRenderContext.Provider value={{ documentId: "doc", workspaceId: "ws" }}><PlantUMLPreview source="Alice -> Bob" /></DocumentRenderContext.Provider></QueryClientProvider>);
  expect(await screen.findByRole("img", { name: "PlantUML" }, { timeout: 3000 })).toHaveAttribute("src", "data:image/png;base64,b2s=");
  expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(2);
});
