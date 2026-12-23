// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagramRenderer } from "./graphics";

const api = vi.hoisted(() => ({ renderDocumentPlantUML: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); });
afterEach(() => vi.useRealTimers());

const busy = () => Object.assign(new Error("busy"), { status: 503 });
function render(signal = new AbortController().signal) {
  return diagramRenderer("doc", "ws", signal)("plantuml", "Alice -> Bob", new Map());
}

it("waits for a busy preview slot and exports the same source after it is released", async () => {
  api.renderDocumentPlantUML.mockRejectedValueOnce(busy()).mockResolvedValueOnce({ png: "cG5n" });
  const result = render().then(value => ({ value }), error => ({ error }));
  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ value: expect.any(Blob) });
  expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(2);
  expect(api.renderDocumentPlantUML.mock.calls[1]).toEqual(api.renderDocumentPlantUML.mock.calls[0]);
});

it("stops retrying a saturated renderer and keeps the failure available to the export panel", async () => {
  const error = busy();
  api.renderDocumentPlantUML.mockRejectedValue(error);
  const result = render().catch(error => error);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toBe(error);
  expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(3);
});

it.each([403, 422, 504])("does not retry status %s", async (status) => {
  const error = Object.assign(new Error("failed"), { status });
  api.renderDocumentPlantUML.mockRejectedValue(error);
  await expect(render()).rejects.toBe(error);
  expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(1);
});

it("cancels a pending retry when the export is canceled or its actor changes", async () => {
  const controller = new AbortController();
  api.renderDocumentPlantUML.mockRejectedValue(busy());
  const result = render(controller.signal).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ name: "AbortError" });
  expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
