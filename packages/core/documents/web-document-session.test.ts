// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { issueKeys } from "../issues/queries";
import { defaultStorage } from "../platform/storage";
import { DocumentDraftRepository, type ContentDraft } from "./draft-repository";
import { observeDocumentGrant, WebDocumentSession, documentContentKey, forgetWebDocument, refreshDocumentAccess } from "./web-document-session";

vi.mock("../api", () => ({
  errorCode: () => undefined,
  api: { getMe: vi.fn(), getDocumentAccess: vi.fn(), getDocumentContent: vi.fn() },
}));
vi.mock("../auth", () => ({
  useAuthStore: { getState: () => ({ user: { id: "actor" }, status: "authenticated" }) },
}));

const scope = { actorId: "actor", workspaceId: "ws", documentId: "doc" };
const client = new QueryClient();
function setup() {
  const session = new WebDocumentSession(client, "actor", "ws");
  vi.mocked(api.getMe).mockResolvedValue({ id: "actor" } as Awaited<ReturnType<typeof api.getMe>>);
  vi.mocked(api.getDocumentAccess).mockResolvedValue({
    owner_id: "actor", revision: 1, scope: "private", scope_role: "edit",
    can_edit: true, can_manage: true, collaborators: [], project_id: null,
  });
  vi.mocked(api.getDocumentContent).mockResolvedValue({
    title: "Doc", body: "A", version: 2, document_revision: 2, source_hash: "a".repeat(64),
    document_format: 0, supported_format_versions: [0, 1], merged: false, sheets: {},
  });
  client.setQueryData(issueKeys.detail("ws", "doc"), { id: "doc", workspace_id: "ws" });
  return session;
}
afterEach(() => {
  client.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(["getMe", "getDocumentAccess", "getDocumentContent"] as const)(
  "retires a page waiting for %s without losing the current visit or joining it on return",
  async stage => {
    const session = setup();
    const opened = await session.verify("doc");
    let reject!: (cause: Error) => void;
    const pending = new Promise<never>((_, fail) => { reject = fail; });
    vi.mocked(api[stage]).mockReturnValueOnce(pending);
    const old = session.verify("doc");
    await vi.waitFor(() => expect(api[stage]).toHaveBeenCalledTimes(2));
    session.leavePage("doc");
    session.require(opened.epoch);
    const next = session.verify("doc");
    expect(next).not.toBe(old);
    await next;
    const before = client.getQueryState(documentContentKey("ws", "doc"))?.dataUpdateCount;
    reject(Object.assign(new Error("late denial"), { status: 403 }));
    await expect(old).rejects.toMatchObject({ status: 403 });
    expect(session.canRead("doc")).toBe(true);
    expect(client.getQueryState(documentContentKey("ws", "doc"))?.dataUpdateCount).toBe(before);
  },
);

it("shares a verification in flight, rechecks later and requires an actual mounted editor", async () => {
  const session = setup();
  const first = session.verify("doc");
  expect(session.verify("doc")).toBe(first);
  await first;
  expect(api.getMe).toHaveBeenCalledBefore(vi.mocked(api.getDocumentAccess));
  expect(api.getDocumentAccess).toHaveBeenCalledBefore(vi.mocked(api.getDocumentContent));
  expect(session.canOpen("doc")).toBe(false);
  const unregister = session.register("doc", () => false);
  expect(session.canLeave("doc")).toBe(false);
  unregister();
  expect(session.canOpen("doc")).toBe(true);
  await session.verify("doc");
  expect(api.getMe).toHaveBeenCalledTimes(2);
  session.invalidate();
  expect(session.canOpen("doc")).toBe(false);
});

it("rejects an identity switch before any document read", async () => {
  const session = setup();
  vi.mocked(api.getMe).mockResolvedValue({id:"other"} as Awaited<ReturnType<typeof api.getMe>>);
  await expect(session.verify("doc")).rejects.toMatchObject({status:412});
  expect(api.getDocumentAccess).not.toHaveBeenCalled();
  expect(api.getDocumentContent).not.toHaveBeenCalled();
});

it("requires fresh verification after closing even if all queries are still warm", async () => {
  const previous = setup();
  await previous.verify("doc");
  previous.register("doc", () => true);
  const fresh = new WebDocumentSession(client, "actor", "ws");
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(previous.canOpen("doc")).toBe(true);
  expect(fresh.canOpen("doc")).toBe(false);
  await expect(fresh.verify("doc")).rejects.toMatchObject({name: "AbortError"});
  network.mockReturnValue(true);
  vi.mocked(api.getDocumentAccess).mockRejectedValueOnce(new Error("timeout"));
  await expect(fresh.verify("doc")).rejects.toThrow("timeout");
  expect(fresh.canOpen("doc")).toBe(false);
  expect(api.getDocumentContent).toHaveBeenCalledTimes(1);
  await fresh.verify("doc");
  fresh.register("doc", () => true);
  expect(fresh.canOpen("doc")).toBe(true);
  expect(api.getMe).toHaveBeenCalledTimes(3);
});

it.each(["close", "forget", "disconnect"])("rejects late access after %s before reading private content", async (event) => {
  setup();
  let open = true;
  const session = new WebDocumentSession(client, "actor", "ws", () => open);
  const access = await api.getDocumentAccess("doc", { workspaceId: "ws" });
  vi.mocked(api.getDocumentAccess).mockImplementationOnce(async () => {
    if (event === "close") open = false;
    if (event === "forget") session.forget("doc");
    if (event === "disconnect") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    return access;
  });
  await expect(session.verify("doc")).rejects.toMatchObject({name: "AbortError"});
  expect(api.getDocumentContent).not.toHaveBeenCalled();
  expect(session.canOpen("doc")).toBe(false);
});

it("drops a successful read that resolves after the session is invalidated", async () => {
  const session = setup();
  const response = await api.getDocumentContent("doc", {workspaceId:"ws", editorId:"actor"});
  vi.mocked(api.getDocumentContent).mockImplementationOnce(async () => {
    session.invalidate();
    return response;
  });
  await expect(session.verify("doc")).rejects.toMatchObject({name:"AbortError"});
  expect(client.getQueryData(documentContentKey("ws","doc"))).toBeUndefined();
});

it("checks each live draft against its original generation and bytes before offline recovery", async () => {
  const session = setup();
  const repo = new DocumentDraftRepository(defaultStorage);
  await session.verify("doc");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const draft:ContentDraft = {
    id:crypto.randomUUID(),scope,body:"A+B",generation:1,updatedAt:1,operation:null,
    base:{body:"A",version:2,documentRevision:2},attachmentIds:[],
  };
  repo.save(draft);
  expect(session.intact("doc")).toBe(false);
  session.track(scope,draft);
  expect(session.intact("doc")).toBe(true);
  repo.save({...draft,generation:2});
  expect(session.intact("doc")).toBe(false);
  repo.save({...draft,body:"edited"});
  expect(session.intact("doc")).toBe(false);
  repo.remove(scope,draft.id);
  expect(session.intact("doc")).toBe(false);
});

it("starts a new check on reconnect and drops a delayed pre-disconnect reply", async () => {
  const session = setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const access = await api.getDocumentAccess("doc", { workspaceId: "ws" });
  vi.mocked(api.getDocumentAccess).mockImplementationOnce(async () => { await held; return access; });
  const old = session.verify("doc");
  await Promise.resolve();
  session.interrupt();
  const fresh = session.verify("doc");
  release();
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
  await fresh;
  expect(api.getMe).toHaveBeenCalledTimes(2);
  expect(api.getDocumentContent).toHaveBeenCalledTimes(1);
});

it.each([403, 404])("blocks the local draft on a %s write and ignores earlier callbacks", async status => {
  const session = setup();
  const { epoch } = await session.verify("doc");
  session.register("doc", () => true);
  expect(session.canOpen("doc")).toBe(true);
  session.rejectWrite(epoch, { status });
  expect(session.canOpen("doc")).toBe(false);
  expect(() => session.require(epoch)).toThrow();
  await session.verify("doc");
  session.register("doc", () => true);
  session.rejectWrite(epoch, { status });
  expect(session.canOpen("doc")).toBe(true);
  expect(() => session.require(epoch)).toThrow();
});

it("never restores a forgotten operation when its document is granted again", async () => {
  const session = setup();
  const first = await session.verify("doc");
  const second = await session.verify("other");
  session.forget("doc");
  await session.verify("doc");
  expect(() => session.require(first.epoch)).toThrow();
  session.rejectWrite(first.epoch, { status: 404 });
  session.require(second.epoch);
  expect(session.canRead("doc")).toBe(true);
  expect(session.canRead("other")).toBe(true);
});

it("retires only the affected operation even after the desktop route has unmounted", async () => {
  const firstTab = setup();
  const otherTab = setup();
  const a = await firstTab.verify("doc");
  const b = await otherTab.verify("other");
  forgetWebDocument(client, "elsewhere", "doc");
  firstTab.require(a.epoch);
  forgetWebDocument(client, "ws", "doc");
  expect(() => firstTab.require(a.epoch)).toThrow();
  otherTab.require(b.epoch);
  const reopened = await otherTab.verify("doc");
  otherTab.require(reopened.epoch);
  expect(() => firstTab.require(a.epoch)).toThrow();
});

it.each([403, 404])("retires a shared grant before an independent %s rejection reaches the UI", async status => {
  const session = setup();
  const sibling = setup();
  const old = await session.verify("doc");
  const other = await sibling.verify("other");
  const same = await sibling.verify("doc");
  const notify = vi.fn();
  const unsubscribe = session.subscribe(notify);
  vi.mocked(api.getDocumentAccess).mockRejectedValueOnce({ status });
  await expect(refreshDocumentAccess(client, "ws", "doc", new AbortController().signal)).rejects.toEqual({ status });
  expect(notify).toHaveBeenCalledWith(status, "doc");
  expect(() => session.require(old.epoch)).toThrow();
  expect(() => sibling.require(same.epoch)).toThrow();
  sibling.require(other.epoch);
  unsubscribe();
});

it("does not let a stale refresh, network failure or view-only grant revoke the new reader", async () => {
  const session = setup();
  const old = await session.verify("doc");
  let fail!: () => void;
  vi.mocked(api.getDocumentAccess).mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject({ status: 404 });
  }));
  const refresh = () => refreshDocumentAccess(client, "ws", "doc", new AbortController().signal);
  const delayed = refresh();
  forgetWebDocument(client, "ws", "doc");
  const fresh = await session.verify("doc");
  fail();
  await expect(delayed).resolves.toEqual(fresh.access);
  session.require(fresh.epoch);
  vi.mocked(api.getDocumentAccess).mockRejectedValueOnce(new TypeError("offline"));
  await expect(refresh()).rejects.toThrow("offline");
  vi.mocked(api.getDocumentAccess).mockResolvedValueOnce({ ...old.access, can_edit: false });
  expect((await refresh()).can_edit).toBe(false);
  session.require(fresh.epoch);
  expect(() => session.require(old.epoch)).toThrow();
});

it("shares reconnect verification on duplicate online events but interrupts it on disconnect", async () => {
  const session = setup();
  await session.verify("doc");
  session.beginReconnect("doc");
  const pending = session.verify("doc");
  session.beginReconnect("doc");
  const repeated = session.verify("doc");
  const results = await Promise.allSettled([pending, repeated]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(repeated).toBe(pending);
  session.beginReconnect("doc");
  const interrupted = session.verify("doc");
  session.interrupt();
  await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
  expect(session.canRead("doc")).toBe(false);
});

it("suspends local reads and incoming receipts until reconnect verifies identity and access", async () => {
  const session = setup();
  const { epoch } = await session.verify("doc");
  session.beginReconnect("doc");
  vi.mocked(api.getMe).mockRejectedValueOnce({ status: 503 });
  await expect(session.verify("doc")).rejects.toMatchObject({ status: 503 });
  expect(() => session.require(epoch)).toThrow();
  expect(session.canRead("doc")).toBe(false);
  await session.verify("doc");
  session.require(epoch);
  expect(session.canRead("doc")).toBe(true);
});

it("only permits a fresh check on a still valid reconnect after transient access failure", async () => {
  const session = setup();
  await session.verify("doc");
  session.beginReconnect("doc");
  vi.mocked(api.getDocumentAccess).mockRejectedValueOnce(new TypeError("network"));
  await expect(session.verify("doc")).rejects.toThrow("network");
  expect(session.canRead("doc")).toBe(false);
  expect(session.canVerify("doc")).toBe(true);
  const task = session.verify("doc");
  expect(session.verify("doc")).toBe(task);
  await task;
  expect(api.getDocumentContent).toHaveBeenCalledTimes(2);
  expect(session.canRead("doc")).toBe(true);
  session.beginReconnect("doc");
  vi.mocked(api.getDocumentAccess).mockRejectedValueOnce({ status: 403 });
  await expect(session.verify("doc")).rejects.toMatchObject({ status: 403 });
  expect(session.canVerify("doc")).toBe(false);
});

it.each([403, 404])("retires a visited document and a pending verification after a direct %s", async status => {
  const session = setup();
  const unsubscribe = session.subscribe(() => {});
  try {
    await session.verify("other");
    const old = await session.verify("doc");
    let finish!: (value: typeof old.content) => void;
    vi.mocked(api.getDocumentContent).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = session.verify("doc");
    await vi.waitFor(() => expect(finish).toBeDefined());
    const observed = observeDocumentGrant(client, "actor", "ws", "doc");
    observed.deny(status);
    expect(session.canRead("other")).toBe(true);
    expect(session.canRead("doc")).toBe(false);
    finish(old.content);
    await expect(pending).rejects.toThrow();
    expect(client.getQueryData(documentContentKey("ws", "doc"))).toBeUndefined();
    await session.verify("doc");
    observed.deny(status);
    expect(session.canRead("doc")).toBe(true);
    const late = observeDocumentGrant(client, "actor", "ws", "doc");
    await session.verify("doc");
    late.deny(status);
    expect(session.canRead("doc")).toBe(true);
  } finally {
    unsubscribe();
  }
});
