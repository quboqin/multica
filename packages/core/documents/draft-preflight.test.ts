// @vitest-environment node
import { expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { createDocumentDraftController } from "./draft-controller";
import { DocumentDraftRepository } from "./draft-repository";
import type { DocumentContent, DocumentCopyInput } from "./schema";
import type { Issue } from "../types";

const scope = { actorId: "alice", workspaceId: "ws", documentId: "doc" };
const base = { body: "old", version: 1, documentRevision: 1 };
const content = (body = base.body): DocumentContent => ({ title: "doc", body, version: 2, document_revision: 2, source_hash: "a".repeat(64), document_format: 0, supported_format_versions: [0, 1], merged: false });
function setup() {
  const entries = new Map<string, string>();
  const repository = new DocumentDraftRepository({ getItem: key => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value); }, removeItem: key => { entries.delete(key); }, keys: () => [...entries.keys()] });
  const transport = {
    read: vi.fn(async () => content()), accept: vi.fn(),
    preflight: vi.fn(async (_body: string, _signal: AbortSignal) => {}),
    commit: vi.fn(async (input: { body: string }) => content(input.body)),
    copy: vi.fn(async (_input: DocumentCopyInput) => ({ id: "copy", kind: "doc", workspace_id: "ws" }) as Issue),
  };
  return { repository, transport, controller: createDocumentDraftController(scope, repository, transport) };
}

it("persists complete candidate before analysis and retains a refusal without issuing a mutation", async () => {
  const { controller, repository, transport } = setup();
  transport.preflight.mockImplementation(async body => {
    expect(repository.list(scope).drafts[0]?.body).toBe(body);
    throw Object.assign(new Error("cannot count"), { status: 422 });
  });
  controller.edit("complete invalid source", base, []);
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(controller.store.getState()).toMatchObject({ status: "invalid-local", draft: { body: "complete invalid source", operation: null } });
});

it("cancels a stale analysis and only sends the newly edited candidate", async () => {
  const { controller, transport } = setup();
  let release!: () => void;
  transport.preflight.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
  controller.edit("stale", base, []);
  const saving = controller.flush();
  await vi.waitFor(() => expect(transport.preflight).toHaveBeenCalledOnce());
  controller.edit("latest", base, []);
  expect(transport.preflight.mock.calls[0]![1].aborted).toBe(true);
  release();
  await saving;
  expect(transport.preflight.mock.calls.map(call => call[0])).toEqual(["stale", "latest"]);
  expect(transport.commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "latest" }));
});

it.each(["commit", "copy"] as const)("replays a lost %s response after recovery without requiring another preflight", async action => {
  const { controller, transport, repository } = setup();
  transport[action].mockRejectedValueOnce(Object.assign(new Error("response lost"), { status: 503 }));
  controller.edit("sent", base, []);
  if (action === "commit") await controller.flush();
  else await expect(controller.copy("Private")).rejects.toThrow("response lost");
  expect(transport.preflight).toHaveBeenCalledOnce();
  transport.preflight.mockRejectedValue(new Error("analyzer now unavailable"));
  const restored = createDocumentDraftController(scope, repository, transport);
  restored.recover(repository.list(scope).drafts[0]!);
  if (action === "commit") await restored.flush(); else await restored.copy("Ignored on replay");
  expect(transport.preflight).toHaveBeenCalledOnce();
  expect(transport[action].mock.calls[1]).toEqual(transport[action].mock.calls[0]);
  expect(restored.store.getState().draft).toBeNull();
});

const diagramBusy = () => new ApiError("busy", 503, "Unavailable", { code: "diagram_analysis_unavailable" });

it.each(["before", "after"])("saves only the latest edit made %s an explicit diagram refusal", async timing => {
  const { controller, transport, repository } = setup();
  transport.commit.mockImplementationOnce(async () => {
    if (timing === "before") controller.edit("latest", base, ["new"]);
    throw diagramBusy();
  });
  controller.edit("first", base, ["old"]);
  await controller.flush();
  expect(controller.store.getState().status).toBe("pending-retry");
  expect(transport.accept).not.toHaveBeenCalled();
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  if (timing === "after") recovered.edit("latest", base, ["new"]);
  expect(recovered.store.getState().draft).toMatchObject({ body: "latest", attachmentIds: ["new"], base });
  await recovered.flush();
  expect(transport.commit.mock.calls.map(([input]) => input.body)).toEqual(["first", "latest"]);
  expect(transport.preflight.mock.calls.map(([body]) => body)).toEqual(["first", "latest"]);
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ base_version: 1, attachment_ids: ["new"] });
  expect(transport.accept).toHaveBeenCalledExactlyOnceWith(content("latest"));
  expect(recovered.store.getState().draft).toBeNull();
});

it("reuses an unchanged diagram request and preserves its identity if the retry response is lost", async () => {
  const { controller, transport, repository } = setup();
  transport.commit.mockRejectedValueOnce(diagramBusy()).mockRejectedValueOnce(new ApiError("lost", 503, "Unavailable"));
  controller.edit("first", base, []);
  await controller.flush();
  await controller.flush();
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  recovered.edit("latest", base, []);
  await recovered.flush();
  const calls = transport.commit.mock.calls;
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]).toEqual(calls[0]);
  expect(calls.map(([input]) => input.body)).toEqual(["first", "first", "first", "latest"]);
  expect(recovered.store.getState().draft).toBeNull();
});

it("checks an unsent strict replacement after recovery and requires confirmation again after refusal", async () => {
  const { controller, repository, transport } = setup();
  controller.resolve("invalid replacement", base, [], true);
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  await recovered.flush();
  expect(transport.preflight).not.toHaveBeenCalled();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(recovered.store.getState()).toMatchObject({ status: "conflict", draft: { operation: null, body: "invalid replacement" } });
  recovered.resolve("invalid replacement", base, [], true);
  transport.preflight.mockRejectedValueOnce(Object.assign(new Error("cannot count"), { status: 422 }));
  await recovered.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(recovered.store.getState()).toMatchObject({ status: "conflict", draft: { operation: null, body: "invalid replacement" } });
  recovered.edit("repaired", base, []);
  await recovered.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  recovered.resolve("repaired", base, [], true);
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "repaired", require_current_version: true }));
});

it.each(["resolve", "reject"])("does not start a stale copy or lose typing when its preflight completes with %s", async result => {
  const { controller, repository, transport } = setup();
  let release!: () => void;
  transport.preflight.mockImplementationOnce(async () => new Promise<void>((resolve, reject) => { release = () => result === "resolve" ? resolve() : reject(Object.assign(new Error("stale refusal"), { status: 422 })); }));
  controller.edit("old copy", base, []);
  const copying = controller.copy("Private");
  const rejected = expect(copying).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(transport.preflight).toHaveBeenCalledOnce());
  controller.edit("new copy", base, []);
  release();
  await rejected;
  expect(transport.copy).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]).toMatchObject({ body: "new copy" });
  expect(repository.list(scope).drafts[0]?.copyOperation).toBeUndefined();
  await controller.copy("Private");
  expect(transport.copy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "new copy" }));
});

it("retains a definite copy preflight refusal across recovery and permits only a repaired new identity", async () => {
  const { controller, repository, transport } = setup();
  transport.preflight.mockRejectedValueOnce(Object.assign(new Error("cannot count"), { status: 422 }));
  controller.edit("invalid copy", base, []);
  await expect(controller.copy("Private")).rejects.toThrow("cannot count");
  expect(transport.copy).not.toHaveBeenCalled();
  const retained = repository.list(scope).drafts[0]!;
  expect(retained.copyOperation?.rejected).toBe(true);
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(retained);
  await expect(recovered.copy("Private")).rejects.toThrow("Edit the refused draft");
  recovered.edit("valid copy", base, []);
  await recovered.copy("Private");
  expect(transport.copy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "valid copy" }));
  expect(transport.copy.mock.calls[0]?.[0]).not.toMatchObject({ mutation_id: retained.copyOperation!.input.mutation_id });
});
