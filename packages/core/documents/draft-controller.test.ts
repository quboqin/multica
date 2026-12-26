// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDocumentDraftController } from "./draft-controller";
import { DocumentDraftRepository } from "./draft-repository";
import type { StorageAdapter } from "../types/storage";
import type { DocumentContent } from "./schema";
import type { Issue } from "../types";

const scope = { actorId: "alice", workspaceId: "ws", documentId: "doc" };
const base = { body: "one\n\ntwo", version: 1, documentRevision: 1 };
const content = (body = base.body, version = 1): DocumentContent => ({ title: "doc", body, version, document_revision: version, source_hash: "a".repeat(64), document_format: 0, supported_format_versions: [0, 1], merged: false });
function setup() {
  const entries = new Map<string, string>();
  const storage: StorageAdapter = { getItem: (key) => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value); }, removeItem: (key) => { entries.delete(key); }, keys: () => [...entries.keys()] };
  const repository = new DocumentDraftRepository(storage);
  const transport = { read: vi.fn(async () => content()), commit: vi.fn(async (input) => content(input.body, 2)), accept: vi.fn(), copy: vi.fn(async () => ({ id: "copy", workspace_id: "ws", kind: "doc" }) as Issue) };
  const controller = createDocumentDraftController(scope, repository, transport);
  return { entries, storage, repository, transport, controller };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each([413, 422])("retains a %s refusal across recovery and submits repaired bytes with a new identity", async (status) => {
  const { controller, transport, repository } = setup();
  transport.commit.mockRejectedValueOnce(Object.assign(new Error("source refused"), { status }));
  controller.edit("refused source", base, []);
  await controller.flush();
  const rejected = transport.commit.mock.calls[0]![0];
  const retained = repository.list(scope).drafts[0]!;
  expect(retained.body).toBe("refused source");
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(retained);
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  recovered.edit("repaired source", base, []);
  await recovered.flush();
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "repaired source", base_version: 1 });
  expect(transport.commit.mock.calls[1]![0].mutation_id).not.toBe(rejected.mutation_id);
  expect(recovered.store.getState().status).toBe("saved");
});

it("sends newer typing after an in-flight refusal without rebasing it over an uncommitted body", async () => {
  const { controller, transport } = setup();
  const sent = deferred<void>(), reject = deferred<void>();
  transport.commit.mockImplementationOnce(async () => {
    sent.resolve(); await reject.promise;
    throw Object.assign(new Error("too large"), { status: 413 });
  });
  controller.edit("refused", base, []);
  const saving = controller.flush();
  await sent.promise;
  controller.edit("already repaired", base, []);
  reject.resolve();
  await saving;
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "already repaired", base_version: 1 });
  expect(controller.store.getState().status).toBe("saved");
});

it("requires confirmation again after a server-refused strict replacement, including recovery", async () => {
  const { controller, transport, repository } = setup();
  transport.commit.mockRejectedValueOnce(Object.assign(new Error("invalid"), { status: 422 }));
  controller.resolve("invalid replacement", base, [], true);
  await controller.flush();
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  recovered.edit("repaired replacement", base, []);
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  expect(recovered.store.getState().status).toBe("conflict");
  recovered.resolve("repaired replacement", base, [], true);
  await recovered.flush();
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "repaired replacement", require_current_version: true });
});

it("persists the copy identity across a lost response and blocks original saves until it settles", async () => {
  const { controller, transport, repository } = setup();
  controller.edit("retained draft", base, []);
  transport.copy.mockRejectedValueOnce(new Error("response lost"));
  await expect(controller.copy("Title")).rejects.toThrow("response lost");
  const operation = repository.list(scope).drafts[0]!.copyOperation!;
  expect(operation.input).toMatchObject({ title: "Title", body: "retained draft", source_version: 1 });
  controller.edit("newer input", base, []);
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  const result = await recovered.copy("Another title");
  expect(transport.copy).toHaveBeenLastCalledWith(operation.input);
  expect(result.cleared).toBe(false);
  expect(recovered.store.getState().draft?.body).toBe("newer input");
  expect(recovered.store.getState().draft?.copyOperation).toBeUndefined();
  expect(recovered.store.getState().status).toBe("conflict");
  expect(repository.list(scope).drafts.find((draft) => draft.id === controller.store.getState().draft?.id)?.copyOperation).toEqual(operation);
});

it("never sends an unpersisted copy", async () => {
  const { controller, transport, storage, repository } = setup();
  controller.edit("draft", base, []);
  storage.setItem = () => { throw new Error("quota"); };
  await expect(controller.copy("Title")).rejects.toThrow("not safely saved");
  expect(transport.copy).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]!.body).toBe("draft");
});

it.each([413, 422])("repairs a clearly refused private copy (%s) after recovery without replaying its rejected body", async (status) => {
  const { controller, transport, repository } = setup();
  controller.edit("refused copy", base, []);
  transport.copy.mockRejectedValueOnce(Object.assign(new Error("source refused"), { status }));
  await expect(controller.copy("Title")).rejects.toThrow("source refused");
  const original = transport.copy.mock.calls[0];
  const recovered = createDocumentDraftController(scope, repository, transport);
  recovered.recover(repository.list(scope).drafts[0]!);
  await expect(recovered.copy("Title")).rejects.toThrow();
  expect(transport.copy).toHaveBeenCalledTimes(1);
  recovered.edit("repaired copy", base, []);
  await recovered.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  const result = await recovered.copy("Title");
  expect(transport.copy.mock.calls[1]).not.toEqual(original);
  expect(transport.copy).toHaveBeenLastCalledWith(expect.objectContaining({ body: "repaired copy", source_version: 1 }));
  expect(result.cleared).toBe(true);
  expect(recovered.store.getState().draft).toBeNull();
});

it("keeps edits made during a refused copy and copies them on the next explicit request", async () => {
  const { controller, transport } = setup();
  const sent = deferred<void>(), finish = deferred<void>();
  transport.copy.mockImplementationOnce(async () => {
    sent.resolve(); await finish.promise;
    throw Object.assign(new Error("too large"), { status: 413 });
  });
  controller.edit("rejected", base, []);
  const copying = controller.copy("Title");
  const rejected = expect(copying).rejects.toThrow("too large");
  await sent.promise;
  controller.edit("new valid draft", base, []);
  finish.resolve(); await rejected;
  expect(controller.store.getState().draft?.body).toBe("new valid draft");
  await controller.copy("Title");
  expect(transport.copy).toHaveBeenLastCalledWith(expect.objectContaining({ body: "new valid draft" }));
  expect(transport.commit).not.toHaveBeenCalled();
});

it("persists before sending and reuses the identical mutation after a lost response", async () => {
  const { controller, transport, repository } = setup();
  controller.edit("first", base, ["attachment"]);
  transport.commit.mockImplementationOnce(async () => { throw new Error("response lost"); });
  await controller.flush();
  expect(controller.store.getState().status).toBe("pending-retry");
  const persisted = repository.list(scope).drafts[0]!;
  expect(persisted.operation?.input).toEqual(transport.commit.mock.calls[0]![0]);
  expect(persisted.attachmentIds).toEqual(["attachment"]);
  await controller.flush();
  expect(transport.commit.mock.calls[1]![0]).toEqual(transport.commit.mock.calls[0]![0]);
  expect(controller.store.getState().status).toBe("saved");
  expect(repository.list(scope).drafts).toEqual([]);
});

it("keeps newer typing and rebases it over a merged acknowledgment before its next save", async () => {
  const { controller, transport, repository } = setup();
  const response = deferred<DocumentContent>();
  const sent = deferred<void>();
  transport.commit.mockImplementationOnce(() => { sent.resolve(); return response.promise; });
  controller.edit("ONE\n\ntwo", base, []);
  const saving = controller.flush();
  await sent.promise;
  controller.edit("ONE newer\n\ntwo", base, []);
  expect(repository.list(scope).drafts[0]?.body).toBe("ONE newer\n\ntwo");
  response.resolve({ ...content("ONE\n\nTWO remote", 3), merged: true });
  await saving;
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "ONE newer\n\nTWO remote", base_version: 3, expected_document_revision: 3 });
  expect(transport.commit.mock.calls[1]![0].mutation_id).not.toBe(transport.commit.mock.calls[0]![0].mutation_id);
  expect(controller.store.getState().draft).toBeNull();
});

it("preserves the draft when reconnection cannot read current access", async () => {
  const { controller, transport, repository } = setup();
  controller.edit("offline", base, []);
  transport.read.mockRejectedValueOnce(new Error("offline"));
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]?.body).toBe("offline");
  await controller.flush();
  expect(transport.read).toHaveBeenCalledTimes(2);
  expect(controller.store.getState().status).toBe("saved");
});

it("does not report local durability or send when storage is full", async () => {
  const { controller, storage, transport } = setup();
  storage.setItem = () => { throw new Error("quota exceeded"); };
  controller.edit("unsaved bytes", base, []);
  expect(controller.store.getState()).toMatchObject({ storageError: "quota exceeded", draft: { body: "unsaved bytes" } });
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(controller.store.getState().storageError).toBe("quota exceeded");
});

it("keeps the storage warning when reconnect cannot read the current version", async () => {
  const { controller, storage, repository, transport } = setup();
  controller.edit("earlier", base, []);
  const write = storage.setItem;
  storage.setItem = () => { throw new Error("quota exceeded"); };
  controller.edit("latest", base, []);
  transport.read.mockRejectedValueOnce(new Error("offline"));
  await controller.flush();
  expect(controller.store.getState()).toMatchObject({
    storageError: "quota exceeded", error: "offline", draft: { body: "latest" },
  });
  expect(repository.list(scope).drafts.map((draft) => draft.body)).toEqual(["earlier"]);
  expect(transport.commit).not.toHaveBeenCalled();

  storage.setItem = write;
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledWith(expect.objectContaining({ body: "latest" }));
  expect(controller.store.getState().status).toBe("saved");
  expect(repository.list(scope).drafts).toHaveLength(0);
});

it("keeps the storage warning and blocks retries when a late 409 meets newer unsaved input", async () => {
  const { controller, repository, storage, transport } = setup();
  const sent = deferred<void>(), reply = deferred<void>();
  transport.commit.mockImplementationOnce(async () => {
    sent.resolve();
    await reply.promise;
    throw Object.assign(new Error("remote changed"), { status: 409 });
  });
  controller.edit("sent", base, []);
  const saving = controller.flush();
  await sent.promise;
  const write = storage.setItem;
  storage.setItem = () => { throw new Error("quota exceeded"); };
  controller.edit("newer", base, []);
  reply.resolve();
  await saving;
  expect(controller.store.getState()).toMatchObject({
    status: "conflict", storageError: "quota exceeded", draft: { body: "newer" },
  });

  controller.edit("manual merge", base, []);
  expect(controller.store.getState()).toMatchObject({ status: "conflict", storageError: "quota exceeded" });
  expect(repository.list(scope).drafts[0]?.body).toBe("sent");
  controller.resolve("manual merge", base, []);
  await controller.flush();
  expect(controller.store.getState()).toMatchObject({ status: "conflict", storageError: "quota exceeded" });
  storage.setItem = write;
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  controller.edit("finished merge", base, []);
  expect(controller.store.getState()).toMatchObject({ status: "conflict", storageError: null });
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  controller.resolve("finished merge", { ...base, version: 2, documentRevision: 2 }, []);
  await controller.flush();
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "finished merge", base_version: 2 });
  expect(repository.list(scope).drafts).toHaveLength(0);
});

it.each(["preflight", "commit"] as const)("requires confirmation after a strict %s refusal even when storage fills", async (phase) => {
  const { storage, repository, transport } = setup();
  const refuse = async () => {
    storage.setItem = () => { throw new Error("quota exceeded"); };
    throw Object.assign(new Error("invalid"), { status: 422 });
  };
  if (phase === "commit") transport.commit.mockImplementationOnce(refuse);
  const controller = createDocumentDraftController(scope, repository, {
    ...transport, preflight: phase === "preflight" ? refuse : undefined,
  });
  controller.resolve("replacement", base, [], true);
  await controller.flush();
  expect(controller.store.getState()).toMatchObject({ status: "conflict", storageError: "quota exceeded" });
  controller.edit("repaired", base, []);
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledTimes(phase === "commit" ? 1 : 0);
});

it.each([false, true])("keeps a recovered merge paused after a confirmed 409 (storage full: %s)", async (full) => {
  const { controller, storage, repository, transport } = setup();
  transport.commit.mockRejectedValueOnce({ status: 409 });
  controller.edit("first edit", base, []);
  await controller.flush();
  controller.edit("unfinished merge", base, []);
  const original = repository.list(scope).drafts[0]!;
  const recovered = createDocumentDraftController(scope, repository, transport);
  const write = storage.setItem;
  if (full) storage.setItem = () => { throw new Error("quota exceeded"); };
  recovered.recover(original);
  storage.setItem = write;
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  expect(recovered.store.getState()).toMatchObject({
    status: "conflict", storageError: full ? "quota exceeded" : null,
    draft: { body: "unfinished merge", operation: { input: transport.commit.mock.calls[0]![0] } },
  });
  expect(recovered.store.getState().draft?.id).not.toBe(original.id);
  recovered.edit("reviewed merge", base, []);
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  recovered.resolve("reviewed merge", { body: "peer", version: 2, documentRevision: 2 }, []);
  await recovered.flush();
  expect(transport.commit).toHaveBeenCalledTimes(2);
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ base_version: 2, body: "reviewed merge" });
  expect(transport.commit.mock.calls[1]![0].mutation_id).not.toBe(original.operation!.input.mutation_id);
  expect(repository.list(scope).drafts).toEqual([original]);
});

it("stops automatic retries on conflict and uses a new mutation after explicit resolution", async () => {
  const { controller, transport } = setup();
  controller.edit("local", base, []);
  transport.commit.mockRejectedValueOnce({ status: 409, message: "conflict" });
  await controller.flush();
  expect(controller.store.getState().status).toBe("conflict");
  controller.edit("edited conflict", base, []);
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  controller.resolve("resolved", { ...base, version: 4, documentRevision: 4 }, []);
  await controller.flush();
  expect(transport.commit.mock.calls[1]![0]).toMatchObject({ body: "resolved", base_version: 4 });
  expect(transport.commit.mock.calls[1]![0].mutation_id).not.toBe(transport.commit.mock.calls[0]![0].mutation_id);
});

it.each([false, true])("keeps overlapping post-send edits in conflict (storage full: %s)", async (full) => {
  const { controller, transport, repository, storage } = setup();
  const response = deferred<DocumentContent>(), sent = deferred<void>();
  transport.commit.mockImplementationOnce(() => { sent.resolve(); return response.promise; });
  controller.edit("sent", base, []);
  const saving = controller.flush();
  await sent.promise;
  controller.edit("new typing", base, []);
  if (full) storage.setItem = () => { throw new Error("quota exceeded"); };
  response.resolve(content("merged remote", 2));
  await saving;
  expect(controller.store.getState().status).toBe("conflict");
  expect(controller.store.getState().draft).toMatchObject({ body: "new typing", base, operation: null });
  if (full) expect(controller.store.getState().storageError).toBe("quota exceeded");
  else expect(repository.list(scope).drafts[0]).toMatchObject({ body: "new typing", base, operation: null });
});

it("isolates local sessions and actors and forks recovery without deleting the original", async () => {
  const { controller, repository, transport } = setup();
  const other = createDocumentDraftController(scope, repository, transport);
  const bob = createDocumentDraftController({ ...scope, actorId: "bob" }, repository, transport);
  controller.edit("first window", base, []);
  other.edit("second window", base, []);
  bob.edit("private bob", base, []);
  const drafts = repository.list(scope).drafts;
  expect(drafts).toHaveLength(2);
  expect(new Set(drafts.map((draft) => draft.id)).size).toBe(2);
  const reopened = createDocumentDraftController(scope, repository, transport);
  reopened.recover(drafts[0]!);
  expect(repository.list(scope).drafts).toHaveLength(3);
  expect(() => createDocumentDraftController({ ...scope, actorId: "bob" }, repository, transport).recover(drafts[0]!)).toThrow();
  await reopened.flush();
  expect(repository.list(scope).drafts).toHaveLength(2);
  expect(repository.list({ ...scope, actorId: "bob" }).drafts[0]?.body).toBe("private bob");
});

it("reports corrupt recovery records without erasing them", () => {
  const { controller, repository, entries } = setup();
  controller.edit("recoverable", base, []);
  const key = [...entries.keys()][0]!;
  entries.set(key, "broken");
  expect(repository.list(scope)).toEqual({ drafts: [], unreadable: 1 });
  expect(entries.get(key)).toBe("broken");
});

it("persists strict replacement identity over failure/recovery and retains the draft on a second conflict", async () => {
  const { controller, repository, transport } = setup();
  controller.edit("Local", base, []);
  controller.resolve("Local", { body: "Confirmed remote", version: 5, documentRevision: 3 }, [], true);
  transport.commit.mockRejectedValueOnce(new Error("response lost"));
  await controller.flush();
  const saved = repository.list(scope).drafts[0]!;
  expect(saved.operation?.input).toMatchObject({ require_current_version: true, base_version: 5, expected_document_revision: 3 });
  const reopened = createDocumentDraftController(scope, repository, transport);
  reopened.recover(saved);
  transport.commit.mockRejectedValueOnce(Object.assign(new Error("remote changed"), { status: 409 }));
  await reopened.flush();
  expect(transport.commit.mock.calls[1]![0]).toEqual(saved.operation!.input);
  expect(reopened.store.getState()).toMatchObject({ status: "conflict", draft: { body: "Local" } });
  await reopened.flush();
  expect(transport.commit).toHaveBeenCalledTimes(2);
});

function largeDiagram(count: number) {
  const id = "019abcde-1111-7111-8111-111111111111";
  const nodes = Array.from({ length: count }, (_, i) => ({ id: `n${i}`, type: "rectangle", label: "node", position: { x: i, y: 0 }, width: 100, height: 60 }));
  return `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-diagram\n${JSON.stringify({ schemaVersion: 1, id, kind: "flowchart", nodes, edges: [] })}\n\`\`\`\n`;
}

it("retains an oversized native diagram, rejects saving/copying, and saves after repair", async () => {
  const { controller, transport, repository } = setup();
  const body = largeDiagram(1001);
  controller.edit(body, base, []);
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]?.body).toBe(body);
  expect(controller.store.getState().error).toContain("1000");
  await expect(controller.copy("Private copy")).rejects.toThrow("1000");
  expect(transport.copy).not.toHaveBeenCalled();
  expect(controller.store.getState().draft?.copyOperation).toBeUndefined();
  controller.edit(largeDiagram(1000), base, []);
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledOnce();
  expect(controller.store.getState().status).toBe("saved");
});

it("validates an explicit replacement without discarding its retained source", async () => {
  const { controller, transport, repository } = setup();
  controller.resolve(largeDiagram(1001), base, [], true);
  await controller.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]?.body).toBe(largeDiagram(1001));
  expect(controller.store.getState().status).toBe("conflict");
  controller.resolve(largeDiagram(1000), base, [], true);
  await controller.flush();
  expect(transport.commit).toHaveBeenCalledOnce();
  expect(transport.commit.mock.calls[0]![0].require_current_version).toBe(true);
});

it("keeps a post-ack conflict through recovery, typing, quota failure and a second race", async () => {
  const { controller, repository, transport, storage } = setup();
  const sent = deferred<void>(), receipt = deferred<DocumentContent>();
  transport.commit.mockImplementationOnce(() => { sent.resolve(); return receipt.promise; });
  controller.edit("sent", base, []);
  const pending = controller.flush();
  await sent.promise;
  controller.edit("later", base, []);
  receipt.resolve(content("merged", 3));
  await pending;
  const [stored] = repository.list(scope).drafts;
  const next = createDocumentDraftController(scope, repository, transport);
  next.recover(stored!);
  await next.flush();
  expect(transport.commit).toHaveBeenCalledTimes(1);
  expect(next.store.getState()).toMatchObject({ status: "conflict", draft: {
    body: "later", base, operation: null,
    acknowledgedConflict: { body: "merged", version: 3, documentRevision: 3 },
  } });
  next.edit("continued", base, []);
  const original = storage.setItem;
  storage.setItem = () => { throw new Error("quota"); };
  const another = createDocumentDraftController(scope, repository, transport);
  another.recover(repository.list(scope).drafts.find(d => d.body === "continued")!);
  storage.setItem = original;
  await another.flush();
  expect(another.store.getState()).toMatchObject({ status: "conflict", storageError: "quota" });
  expect(transport.commit).toHaveBeenCalledTimes(1);
  transport.commit.mockRejectedValueOnce(Object.assign(new Error("race"), { status: 409 }));
  another.resolve("chosen", { body: "merged", version: 3, documentRevision: 3 }, []);
  await another.flush();
  await another.flush();
  expect(transport.commit).toHaveBeenCalledTimes(2);
  expect(another.store.getState().status).toBe("conflict");
  expect(repository.read(scope, stored!.id)).toEqual(stored);
});

it.each(["503", "edit", "quota", "read", "interrupted"])("keeps the original base and comparison across an unsent replacement (%s)", async failure => {
  const { repository, storage, transport } = setup();
  const comparison = { body: "changed elsewhere", version: 2, documentRevision: 2 };
  const write = storage.setItem;
  const controller = createDocumentDraftController(scope, repository, {
    ...transport, preflight: async () => {
      if (failure === "quota") storage.setItem = () => { throw new Error("quota"); };
      if (failure === "edit") controller.edit("continued", comparison, []);
      if (failure === "503") throw Object.assign(new Error("busy"), { status: 503 });
    },
  });
  controller.edit("local", base, []);
  controller.resolve("local", comparison, [], true);
  if (failure === "read") transport.read.mockRejectedValueOnce(new Error("network"));
  if (failure !== "interrupted") {
    await controller.flush();
    await controller.flush();
    expect(controller.store.getState().status).toBe("conflict");
  }
  if (failure === "quota") {
    controller.edit("memory draft", comparison, []);
    expect(controller.store.getState()).toMatchObject({ storageError: "quota", draft: { body: "memory draft" } });
    storage.setItem = write;
  }
  const record = repository.list(scope).drafts[0]!;
  const fresh = createDocumentDraftController(scope, repository, transport);
  fresh.recover(record);
  for (let i = 0; i < 3; ++i) await fresh.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(fresh.store.getState()).toMatchObject({ status: "conflict", draft: {
    body: failure === "edit" ? "continued" : "local", base, replacementConflict: comparison,
  } });
  fresh.edit("after recovery", comparison, []);
  await fresh.flush();
  expect(transport.commit).not.toHaveBeenCalled();
  expect(repository.read(scope, record.id)).toEqual(record);
  fresh.resolve("after recovery", comparison, [], true);
  transport.commit.mockRejectedValueOnce(Object.assign(new Error("race"), { status: 409 }));
  await fresh.flush();
  await fresh.flush();
  expect(transport.commit).toHaveBeenCalledOnce();
  expect(transport.commit.mock.calls[0]![0]).toMatchObject({ base_version: 2, expected_document_revision: 2, require_current_version: true });
  expect(fresh.store.getState()).toMatchObject({ status: "conflict", draft: { body: "after recovery", base } });
});
