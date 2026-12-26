import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directory, entrypoint, fixture, head } from "./fixture.mjs";
import { authorizations, deliverySource, deliveryOwner, reopenDelivery, witnessStore } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { reportGate } from "./checks.mjs";
import { journal, writerSession } from "./journal.mjs";
import { digest } from "./policy.mjs";

export function partition(t, name, state) {
  const root = directory(t);
  const records = directory(t);
  const witness = witnessStore(records, digest("deployment"), name);
  journal(root, name, witness, state).close();
  const file = join(root, name + ".json");
  return { directory: root, records, witness, file, read: () => JSON.parse(readFileSync(file, "utf8")).state };
}

export function loseReadback(witness, when = () => true) {
  const commit = witness.commit;
  witness.commit = (...args) => {
    commit(...args);
    if (!when(JSON.parse(args[3]).state)) return;
    witness.commit = commit;
    const read = witness.head;
    witness.head = () => { witness.head = read; throw new Error("OFFLINE"); };
  };
}

export async function scenario(t, deployment = undefined) {
  let close;
  t.after(() => close?.());
  const f = fixture(undefined, false, deployment);
  const { config, keys, now } = f;
  const books = { gate: partition(t, "gate", {}), approvals: partition(t, "approvals", {}),
    channel: partition(t, "channel", []) };
  const originals = new Map();
  const pending = [];
  const archive = {
    put(key, envelope) {
      if (originals.has(key)) assert.deepEqual(originals.get(key), envelope);
      originals.set(key, structuredClone(envelope));
    },
    get: (key) => originals.get(key), pending: () => pending,
  };
  const alerts = [];
  const alert = (event) => alerts.push(event);
  const seal = (domain, record) => f.seal("channel", domain, record);
  const session = writerSession(config.deployment, alert);
  close = session.close;
  f.gate = reportGate(session.reopen("gate", books.gate), now);
  const approvals = authorizations(session.reopen("approvals", books.approvals), config, keys, f.gate.registerRetry);
  const channel = deliverySource({ config, keys, now, archive, seal,
    journal: session.reopen("channel", books.channel), approvals });
  Object.assign(f.sources, { approvals, channel });
  const { c, run, deliver, view } = await entrypoint(t, f);
  const { directory, witness } = c;
  // Independent readback must not follow c.witness to a client session.
  f.sources.applied = () => {
    const bytes = readFileSync(join(directory, "controller.json"), "utf8");
    assert.equal(digest(["controller", bytes]), witness.head("controller"));
    return JSON.parse(bytes).state;
  };
  deliver(f.envelope());
  await run("drain");
  for (let n = 0; n < 3; n++) await run("tick");
  f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
  await run("tick");
  await run("tick");
  const job = () => Object.values(view().jobs)[0];
  const history = () => job().history.processtree;
  const [old] = history();
  assert.equal(old.report.conclusion, "failure");
  assert.ok(old.result.cleanup_digest);
  const { task_id: taskId, candidate_key: key } = old.plan;
  const checkId = old.check_run_id;
  const retry = () => f.envelope("control", { action: "retry", sha: head, subject: taskId });
  const early = retry();
  const id = early.delivery;
  archive.put(id, early);
  pending.push({ delivery: id, fingerprint: digest(early) });
  const calls = () => [f.requests.filter((r) => r.method !== "GET").length,
    f.calls.filter((op) => ["prepare", "execute"].includes(op)).length];
  const before = calls();
  const firstRead = f.requests.length;
  const reads = () => f.requests.slice(firstRead).filter((r) => r.path.startsWith("/check-runs/")).map((r) => r.path);
  function unchanged() {
    assert.deepEqual(calls(), before);
    assert.deepEqual(history()[0].report, old.report);
    assert.deepEqual(history()[0].result, old.result);
  }
  const supervision = { freeze: () => true, activate: () => true, abort: () => true };
  const options = { config, keys, now, archive, seal, alert, applied: f.sources.applied, supervision,
    get owners() {
      return Object.fromEntries(Object.entries(books).map(([name, book]) =>
        [name, deliveryOwner(name, { config, keys, now, archive, seal, book, alert, applied: f.sources.applied })]));
    } };

  async function resume(execute = undefined) {
    close();
    const next = reopenDelivery(options);
    const controllerSession = writerSession(config.deployment, alert);
    close = () => { next.close(); controllerSession.close(); };
    Object.assign(f.sources, { approvals: next.signer.approvals, channel: next.signer.channel });
    f.sources.reports.status = next.signer.status;
    f.sources.proposal = ({ target }) => target === key || target === taskId ? job() : undefined;
    Object.assign(c, next.controller(controllerSession.watch("controller", witness)));
    await next.resume({ taskId, checkId, services: f, invoke: () => execute
      ? execute(c) : control("resume", [taskId, checkId], c, f, f.manager) });
    const ports = { controller: c, intake: next.intake, bind: next.bind };
    f.gate = c.gate;
    return ports;
  }
  return { f, c, books, pending, id, taskId, early, key, checkId, alerts, options, archive, now, retry, close: () => close(),
    history, unchanged, reads, view, run, deliver, resume, supervision, hold: () => f.gate.begin(key, taskId, view().sequence) };
}
