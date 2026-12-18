// Independent, offline-capable adapters. Deploy at the channel, witness and
// signing authorities, never in the candidate or inside the controller.
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, hex, id, repoId, requireValid, scopes, sha, task, time, utc } from "./policy.mjs";
import { receive } from "./intake.mjs";
import { checkFence, terminalResult } from "./manager.mjs";
import { approval, signed } from "./trust.mjs";
import { closedBy, closedFailure, conclusions, readCheck, readClosed, reconcile, reportGate, summary, verifyFailure } from "./checks.mjs";
import { locked, validate, validateJob } from "./store.mjs";
import { drain } from "./controller.mjs";
import { writerSession } from "./journal.mjs";

// Local calls retain their own unexported invocation identity through awaits.
const controllerCalls = new AsyncLocalStorage();
const controllerRefusals = new WeakMap();
const controllerExports = new AsyncLocalStorage();
const controllerWaits = new WeakMap();
const waitingReplies = new WeakMap();
const releaseErrors = new WeakMap();
const releaseReplies = new WeakMap();
const commandFailures = new WeakMap();
const replyReasons = new Set(["CHECKPOINT_BINDING", "CHECK_ID", "CHECK_IDENTITY", "READBACK", "UNTRUSTED", "DRIFT",
  "REVOKED", "FROZEN", "INTENT", "AUTHORITY", "SIGNATURE", "SEMANTICS", "MEASUREMENT", "BINDING", "CLEANUP",
  "GENERATION", "UNSIGNED_CANCEL"]);

// The installed bootstrap calls this only after authenticating the signed
// invocation. Refusal and in-flight responses never convey independent proof.
export async function controllerReply(binding, invoke) {
  const { deployment, nonce, ownerId, taskId, checkId, candidateKey } = binding;
  requireValid([deployment, nonce, ownerId, taskId, candidateKey].every(hex) && id(checkId), "BINDING");
  /** @type {{binding: Readonly<any>, failure: {error: any, proof: any} | null}} */
  const call = { binding: Object.freeze({ deployment, nonce, ownerId, taskId, checkId, candidateKey }), failure: null };
  return controllerExports.run(call, async () => {
    try { return await invoke(); }
    catch (error) {
      const releasing = error instanceof Error ? releaseErrors.get(error) : undefined;
      if (releasing?.call === call) {
        const reply = Object.freeze({ schema: 1, status: "release_pending", code: "RELEASE_PENDING", source: "controller",
          ...call.binding, business: Object.freeze({ status: "completed" }),
          release: Object.freeze({ status: "unknown", writer: releasing.writer }) });
        releaseReplies.set(reply, { ...call.binding, writer: releasing.writer });
        return reply;
      }
      if (error instanceof Error && controllerWaits.get(error) === call) {
        const reply = Object.freeze({ schema: 1, status: "in_flight", code: "IN_FLIGHT", source: "controller", ...call.binding });
        waitingReplies.set(reply, call.binding);
        return reply;
      }
      // Only the current controller reader can set this private call result.
      // Matching public properties, an old error or a transport name cannot.
      if (!(error instanceof Error) || !call.failure || call.failure.error !== error) throw error;
      const { proof } = call.failure;
      const status = (value) => ["confirmed", "unknown"].includes(value?.status) ? { status: value.status } : undefined;
      const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
      const code = cause instanceof Error ? Object.getOwnPropertyDescriptor(cause, "message")?.value : undefined;
      const reason = replyReasons.has(code) ? code : "AUDIT_INVALID";
      return { schema: 1, status: "rejected", code: "AUDIT_INVALID", source: "controller", stage: proof.stage,
        ...call.binding, reason, readback: { status: "matched" },
        ...(proof.stage === "report" ? { freeze: status(Object.getOwnPropertyDescriptor(error, "freeze")?.value) } : {}),
        registration: status(Object.getOwnPropertyDescriptor(error, "registration")?.value) };
    }
  });
}

// The caller must authenticate the actual replying process and connection
// before passing its response here. Equality checks alone grant no identity.
export function controllerRefusal(reply, expected) {
  requireValid(hex(expected?.nonce) && hex(reply?.nonce) &&
    reply.schema === 1 && reply.status === "rejected" && reply.code === "AUDIT_INVALID" &&
    reply.source === "controller" && reply.readback?.status === "matched" &&
    ["audit", "report"].includes(reply.stage) &&
    ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"].every((key) => reply[key] === expected[key]) &&
    (replyReasons.has(reply.reason) || reply.reason === "AUDIT_INVALID"), "BINDING");
  const state = (value) => {
    requireValid(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Reflect.ownKeys(value).length === 1 && Object.hasOwn(value, "status"), "BINDING");
    const status = Object.getOwnPropertyDescriptor(value, "status")?.value;
    requireValid(["confirmed", "unknown"].includes(status), "BINDING");
    return { status };
  };
  requireValid(reply.stage === "report" || reply.freeze === undefined, "BINDING");
  return new ControllerAuditRefusal({ ...expected, cause: new Error(reply.reason), stage: reply.stage,
    freeze: reply.stage === "report" ? state(reply.freeze) : undefined, registration: state(reply.registration) });
}

// Like controllerRefusal, this requires process/connection authentication by
// the protected transport first. A wire frame alone is not a trusted result.
export function controllerInFlight(reply, expected) {
  const names = ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"];
  requireValid(reply && [Object.prototype, null].includes(Object.getPrototypeOf(reply)) &&
    Reflect.ownKeys(reply).length === 10 &&
    ["schema", "status", "code", "source", ...names].every((key) =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(reply, key) ?? {}, "value")), "BINDING");
  requireValid(reply.schema === 1 && reply.status === "in_flight" && reply.code === "IN_FLIGHT" &&
    reply.source === "controller" && names.every((key) => reply[key] === expected?.[key]) &&
    names.filter((key) => key !== "checkId").every((key) => hex(reply[key])) && id(reply.checkId), "BINDING");
  const binding = Object.freeze(Object.fromEntries(names.map((key) => [key, reply[key]])));
  const result = Object.freeze({ schema: 1, status: "in_flight", code: "IN_FLIGHT", source: "controller", ...binding });
  waitingReplies.set(result, binding);
  return result;
}

// Authentication and routing to this invocation precede this wire decoder.
export function controllerReleasePending(reply, expected) {
  const names = ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"];
  const data = (value, keys) => value && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));
  requireValid(data(reply, ["schema", "status", "code", "source", ...names, "business", "release"]), "BINDING");
  requireValid(reply.schema === 1 && reply.status === "release_pending" && reply.code === "RELEASE_PENDING" &&
    reply.source === "controller" && names.every((key) => reply[key] === expected?.[key]) &&
    names.filter((key) => key !== "checkId").every((key) => hex(reply[key])) && id(reply.checkId) &&
    data(reply.business, ["status"]) && reply.business.status === "completed" &&
    data(reply.release, ["status", "writer"]) && reply.release.status === "unknown" && hex(reply.release.writer), "BINDING");
  const binding = Object.fromEntries(names.map((key) => [key, reply[key]]));
  const result = Object.freeze({ schema: 1, status: "release_pending", code: "RELEASE_PENDING", source: "controller",
    ...binding, business: Object.freeze({ status: "completed" }), release: Object.freeze({ status: "unknown", writer: reply.release.writer }) });
  releaseReplies.set(result, { ...binding, writer: reply.release.writer });
  return result;
}

// The installed transport authenticates the process, connection and current
// signed invocation before mapping this exact generic command failure.
export function controllerCommandFailure(result, expected) {
  const names = ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"];
  requireValid(result?.exit === 1 && Array.isArray(result.stdout) && result.stdout.length === 0 &&
    Array.isArray(result.stderr) && result.stderr.length === 1 && result.stderr[0] === "BOOT_DENIED" &&
    names.filter((name) => name !== "checkId").every((name) => hex(expected?.[name])) && id(expected?.checkId), "BINDING");
  const error = new Error("BOOT_DENIED");
  commandFailures.set(error, Object.freeze(Object.fromEntries(names.map((name) => [name, expected[name]]))));
  return error;
}

// Append-only CAS. The independently owned directory is not mounted in the
// client. A partial record or removed predecessor fails closed.
export function witnessStore(directory, deployment, role) {
  const stat = lstatSync(directory);
  requireValid(realpathSync(directory) === directory && stat.uid === process.getuid?.() &&
    stat.isDirectory() && (stat.mode & 0o777) === 0o700 && hex(deployment) && /^[a-z]+$/.test(role), "OWNER");
  const nameFor = (name, version) => {
    requireValid(name === role || role === "controller" && name === "clock", "PARTITION");
    return join(directory, digest([repoId, deployment, role, name]) + "." + version);
  };
  function read(name) {
    let previous = null;
    const prefix = nameFor(name, "").slice(directory.length + 1);
    const count = readdirSync(directory).filter((file) => file.startsWith(prefix)).length;
    for (let version = 1; version <= count; version++) {
      const raw = readFileSync(nameFor(name, version), "utf8");
      const row = JSON.parse(raw);
      requireValid(row.previous === previous && row.version === version && hex(row.next), "WITNESS");
      previous = row.next;
    }
    return { previous, version: count + 1 };
  }
  return {
    head: (name) => read(name).previous,
    commit(name, previous, next, record) {
      const current = read(name);
      const { version } = current;
      const body = JSON.parse(record);
      requireValid(current.previous === previous && body.previous === previous && body.version === version &&
        digest([name, record]) === next, "ROLLBACK");
      const fd = openSync(nameFor(name, version), "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ previous, version, next }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const parent = openSync(directory, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    },
  };
}

// The protected archive owns original bytes. Re-fetch and verify on every
// replay. A failed capture cannot produce a durable ACK. The authorization
// owner receives withdrawals here, before any controller cursor advances.
export function deliverySource({ config, keys, now, journal, archive, seal, approvals }) {
  const rows = journal.state;
  function original(n, signal) {
    signal?.throwIfAborted();
    const row = rows[n - 1];
    requireValid(journal.current() && row && row.record.sequence === n, "GAP");
    const { record, signature } = row;
    const envelope = archive.get(record.delivery);
    signed(keys.channel, "delivery", record, signature);
    requireValid(envelope && digest(envelope) === record.digest && record.event === envelope.event &&
      record.delivery === envelope.delivery && record.deployment === config.deployment, "ORIGINAL");
    const request = receive(envelope, config, keys, time(record.captured_at));
    requireValid(record.semantics === digest([record.digest, request]), "SEMANTICS");
    return structuredClone({ record, signature, request, envelope });
  }
  // Only the independent signer may access original(). The controller's
  // endpoint has no option, callback or return field for raw deliveries.
  return {
    highWater() {
      requireValid(journal.current(), "WITNESS");
      return rows.length;
    },
    original,
    delivery(n, signal) {
      const { record, signature, request } = original(n, signal);
      return { record, signature, request };
    },
    header(n, signal) {
      const { record, signature } = original(n, signal);
      return { record, signature };
    },
    capture(envelope, fingerprint, deployment, replayOnly = false) {
      requireValid(journal.current() && deployment === config.deployment && fingerprint === digest(envelope), "CHANNEL");
      const prior = rows.find((row) => row.record.delivery === envelope.delivery);
      if (prior) {
        requireValid(prior.record.digest === fingerprint, "REPLAY");
        original(prior.record.sequence);
        return structuredClone(prior);
      }
      // An authorization intent may have survived a crash before the
      // delivery commit. Recover exactly those bytes and the original time.
      const intent = approvals.lookup(envelope.delivery);
      if (intent) requireValid(intent.fingerprint === fingerprint, "REPLAY");
      if (!intent && replayOnly) return null;
      const at = intent?.at ?? now();
      const request = receive(envelope, config, keys, at);
      const record = { sequence: rows.length + 1, deployment, delivery: envelope.delivery,
        event: envelope.event, digest: fingerprint, captured_at: utc(at), semantics: digest([fingerprint, request]) };
      const row = { record, signature: seal("delivery", record) };
      if (!intent) archive.put(envelope.delivery, envelope);
      requireValid(digest(archive.get(envelope.delivery)) === fingerprint, "ARCHIVE");
      if (request.action) approvals.record(request, at, fingerprint);
      rows.push(row);
      journal.save();
      return structuredClone(row);
    },
  };
}

export function authorizations(db, config, keys, registerRetry) {
  function all() {
    requireValid(db.current(), "WITNESS");
    return structuredClone(Object.values(db.state));
  }
  function lookup(key) {
    requireValid(db.current(), "WITNESS");
    return structuredClone(db.state[key]);
  }
  return {
    lookup,
    record(request, at, fingerprint) {
      approval(request, config, keys, at);
      const saved = lookup(request.request);
      if (saved) {
        requireValid(saved.fingerprint === fingerprint && digest(saved.request) === digest(request) && saved.at === at, "REPLAY");
        return;
      }
      const intent = { request: structuredClone(request), at, fingerprint, status: "pending" };
      if (request.action === "retry") {
        intent.reportPending = registerRetry(request.request, request.subject, digest(request));
        requireValid(typeof intent.reportPending === "boolean", "RETRY_ORDER");
      }
      db.state[request.request] = intent;
      db.save();
    },
    // Called only with a witnessed, committed controller decision. Stops
    // take effect at capture, even if the controller is still offline.
    settle(decision) {
      const { record, signature, rejected, decided_at } = decision;
      signed(keys.channel, "delivery", record, signature);
      const row = lookup(record.delivery);
      requireValid(row && record.deployment === config.deployment && row.fingerprint === record.digest &&
        record.semantics === digest([record.digest, row.request]) && row.at === time(record.captured_at) &&
        time(decided_at) >= row.at, "INTENT");
      const outcome = digest({ record, signature, rejected, decided_at });
      if (row.status !== "pending") {
        requireValid(row.outcome === outcome, "CONFLICT");
        return;
      }
      const stop = ["cancel", "revoke"].includes(row.request.action);
      if (!rejected && row.request.action === "retry") requireValid(row.reportPending === false, "RETRY_ORDER");
      if (!rejected && !stop) approval(row.request, config, keys, time(decided_at));
      db.state[record.delivery] = { ...row, status: rejected ? "rejected" : "effective",
        rejected, decided_at, outcome };
      db.save();
    },
    check(token) {
      return all().some(({ request: r, at }) => {
        approval(r, config, keys, at);
        return r.tested_sha === token.tested_sha &&
          (r.action === "cancel" && r.subject === token.task_id ||
           r.action === "revoke" && r.subject === token.candidate_key);
      });
    },
    all,
  };
}

function sourceFacts(source, origin, job, config, keys) {
  const size = source.highWater();
  const chain = new Map();
  const controls = new Map();
  const headers = [];
  /** @type {import("./contracts.js").Checkpoint["delivery"] | undefined} */
  let delivery;
  for (let n = 1; n <= size; n++) {
    const { record, signature, envelope } = source.original(n);
    signed(keys.channel, "delivery", record, signature);
    requireValid(record.sequence === n && record.delivery === envelope.delivery &&
      record.deployment === config.deployment && record.event === envelope.event &&
      record.digest === digest(envelope), "ORIGINAL");
    headers.push(record);
    const request = receive(envelope, config, keys, time(record.captured_at));
    requireValid(record.semantics === digest([record.digest, request]), "SEMANTICS");
    if (request.event === "push") {
      const after = request.tested_sha;
      requireValid(!chain.has(request.before) || chain.get(request.before) === after, "FORK");
      chain.set(request.before, after);
    }
    if (request.action) {
      requireValid(!controls.has(record.delivery), "REPLAY");
      controls.set(record.delivery, { request, record, signature });
    }
    if (record.delivery === job.delivery) {
      requireValid(isDeepStrictEqual(request, job.request), "SEMANTICS");
      delivery = { id: job.delivery, key: job.key, fingerprint: digest([record.event, envelope.body]),
        proof: { record, signature }, before: request.before, after: request.tested_sha,
        semantics: digest([record.digest, request]) };
    }
  }
  let cursor = sha(origin);
  while (chain.has(cursor)) {
    const after = chain.get(cursor);
    chain.delete(cursor);
    cursor = after;
  }
  requireValid(!chain.size && size === source.highWater(), "GAP");
  return { size, delivery, controls, cursor, headers };
}

// The gate counter is only a claim. Verify the applied prefix against
// every original header, including intervening batches and rejections.
function checkPrefix(facts, gate, applied) {
  requireValid((!gate || gate.sequence === facts.size) && applied?.sequence === facts.size &&
    applied.received === facts.size && applied.cursor === facts.cursor &&
    !Object.keys(applied.inbox).length && !Object.keys(applied.outcomes).length, "DELIVERY_GAP");
  for (const record of facts.headers) {
    const row = applied.deliveries[record.delivery];
    requireValid(row?.sequence === record.sequence && row.header === digest(record), "DELIVERY_GAP");
  }
}

// Only the protected transport maps a lost or unclassifiable reply to this
// error. An authenticated controller rejection remains an ordinary error.
export class TransportUnknown extends Error {
  constructor() { super("TRANSPORT_UNKNOWN"); }
}

// Construct only after the protected transport authenticates this controller
// response and its current request. This conveys a refusal, never read proof.
export class ControllerAuditRefusal extends Error {
  constructor({ deployment, ownerId, taskId, checkId, candidateKey, cause, stage = "audit", freeze, registration }) {
    super("AUDIT_INVALID", { cause });
    requireValid(hex(deployment) && hex(ownerId) && hex(taskId) && id(checkId) && hex(candidateKey), "BINDING");
    requireValid(["audit", "report"].includes(stage) && (stage === "report"
      ? freeze && ["confirmed", "unknown"].includes(freeze.status) : freeze === undefined), "BINDING");
    requireValid(registration === undefined || ["confirmed", "unknown"].includes(registration.status), "BINDING");
    this.controller = Object.freeze({ deployment, ownerId, taskId, checkId, candidateKey, stage });
    if (freeze) Object.defineProperty(this, "freeze", { value: Object.freeze({ status: freeze.status,
      ...(freeze.status === "unknown" ? { cause: freeze.cause } : {}) }) });
    if (registration) Object.defineProperty(this, "registration", { value: Object.freeze({ status: registration.status,
      ...(registration.status === "unknown" ? { cause: registration.cause } : {}) }) });
  }
}

function captureCapabilities(endpoint) {
  requireValid(endpoint && [Object.prototype, null].includes(Object.getPrototypeOf(endpoint)), "CAPABILITY");
  const names = Reflect.ownKeys(endpoint);
  requireValid(names.length === 2 && names.includes("lookup") && names.includes("record"), "CAPABILITY");
  const descriptors = Object.getOwnPropertyDescriptors(endpoint);
  for (const name of ["lookup", "record"]) {
    requireValid(Object.hasOwn(descriptors[name], "value") &&
      typeof descriptors[name].value === "function", "CAPABILITY");
  }
  return Object.freeze(Object.fromEntries(["lookup", "record"].map((name) => {
    const fn = descriptors[name].value;
    return [name, (...args) => Reflect.apply(fn, endpoint, args)];
  })));
}

// The factory has no global close or guard. Only a successful open returns
// that incarnation's lifecycle capabilities, bound to its actual book.
export function deliveryOwner(name, { config, keys, now, book, archive, seal, alert, applied }) {
  requireValid(["gate", "approvals", "channel"].includes(name), "PARTITION");
  let opened = false;
  return {
    open(dependencies = {}, ownerId) {
      requireValid(!opened && hex(ownerId), "LOCKED");
      const capture = name === "channel" ? captureCapabilities(dependencies.approvals) : undefined;
      const session = writerSession(config.deployment, alert);
      try {
        const db = session.reopen(name, book);
        opened = true;
        const guard = () => { session.guard(); requireValid(db.current(), "WITNESS"); };
        let sealed = false;
        let writing = 0;
        const version = () => {
          guard();
          const head = book.witness.head(name);
          requireValid(hex(head), "WITNESS");
          return head;
        };
        const lifecycle = { ownerId, guard, close: session.close, version,
          seal(expected) {
            session.guard();
            requireValid(!sealed && writing === 0, "HANDOFF_SEALED");
            sealed = true;
            requireValid(version() === expected, "VERSION");
            return () => { guard(); requireValid(sealed, "HANDOFF_SEALED"); sealed = false; };
          },
        };
        const expose = (ports, writes) => Object.fromEntries(Object.entries(ports).map(([key, fn]) =>
          [key, writes.includes(key) ? session.bind((...args) => {
            requireValid(!sealed, "HANDOFF_SEALED");
            writing++;
            try { return fn(...args); } finally { writing--; }
          }) : fn]));

        if (name === "gate") {
          const gate = reportGate(db, now);
          return { ...lifecycle, ...expose(gate, ["begin", "complete", "freeze", "registerRetry"]), inspect: session.bind(() => {
            guard();
            return structuredClone(db.state);
          }) };
        }
        if (name === "approvals") {
          const grants = authorizations(db, config, keys, session.bind(dependencies.registerRetry));
          const ports = { ...grants, settle: session.bind((decision) => {
            requireValid(isDeepStrictEqual(applied().outcomes[decision.record.delivery], decision), "INTENT");
            grants.settle(decision);
          }) };
          return { ...lifecycle, ...expose(ports, ["record", "settle"]) };
        }
        return { ...lifecycle, ...expose(deliverySource({ config, keys, now, archive, seal, journal: db, approvals: capture }), ["capture"]) };
      } catch (error) { session.close(); throw error; }
    },
  };
}

// Only the protected supervisor owns this coordinator and the archive.
// freeze/activate confirm external identity retirement and in-flight accounting.
// Its result is projected separately for each authenticated role by provision.
export function reopenDelivery({ config, keys, now, archive, owners, supervision, alert, applied }) {
  // Only this supervisor's target readback can construct this result.
  // A same-named error from another ledger entry is not Check evidence.
  class ReadbackConflict extends Error {
    constructor(taskId, checkId) {
      super("REPORT_CONFLICT");
      this.readback = Object.freeze({ taskId, checkId });
    }
  }
  class LedgerInvalid extends Error {
    constructor(cause) { super("LEDGER_INVALID", { cause }); }
  }
  class AuditInvalid extends Error {
    constructor(cause, proof) {
      super("AUDIT_INVALID", { cause });
      this.audit = Object.freeze({ candidateKey: proof.candidateKey });
      this.readback = Object.freeze({ taskId: proof.taskId, checkId: proof.checkId, status: "matched" });
    }
  }
  class AuditUnverified extends Error {
    constructor(cause, proof) {
      super("AUDIT_UNVERIFIED", { cause });
      this.audit = Object.freeze({ candidateKey: proof.candidateKey, status: "unconfirmed" });
      this.readback = Object.freeze({ taskId: proof.taskId, checkId: proof.checkId, status: "matched" });
    }
  }
  class RegisteredConflict extends Error {
    constructor(cause, taskId, checkId) {
      super("CONFLICT_UNVERIFIED", { cause });
      this.registration = Object.freeze({ source: "controller", taskId, checkId });
    }
  }
  class ControllerAuditInvalid extends Error {
    constructor(rejection, proof) {
      super("AUDIT_INVALID", { cause: rejection.cause });
      this.source = "controller";
      this.stage = proof.stage ?? "audit";
      this.rejection = rejection;
      this.audit = Object.freeze({ candidateKey: proof.candidateKey });
      this.readback = Object.freeze({ taskId: proof.taskId, checkId: proof.checkId, status: "matched" });
      if (rejection.freeze) Object.defineProperty(this, "freeze", { value: rejection.freeze });
      if (rejection.registration) Object.defineProperty(this, "registration", { value: rejection.registration });
    }
  }
  class ControlWitnessUnavailable extends Error {
    constructor(original, cause, taskId, checkId) {
      super("CONTROL_WITNESS_UNAVAILABLE", { cause: original });
      this.reply = Object.freeze({ status: original instanceof TransportUnknown ? "unknown" : "rejected" });
      this.witness = Object.freeze({ status: "unreadable", cause });
      this.registration = Object.freeze({ status: "unconfirmed", taskId, checkId });
    }
  }
  // A dependency may freeze its refusal. Diagnostics and rollback belong
  // to this invocation, never to that externally owned exception. This
  // carrier grants no Check or audit provenance to the original error.
  class InvocationRejected extends Error {
    constructor(original, downgrade = /** @type {string | undefined} */ (undefined)) {
      super(downgrade ?? (original instanceof Error ? original.message : "CONTROLLER_REJECTED"), { cause: original });
      this.original = original;
      if (downgrade) this.downgrade = Object.freeze({ reason: downgrade });
    }
  }
  const ownedFailure = (error) => error instanceof ReadbackConflict || error instanceof LedgerInvalid || error instanceof AuditInvalid ||
    error instanceof AuditUnverified || error instanceof RegisteredConflict || error instanceof ControllerAuditInvalid ||
    error instanceof ControlWitnessUnavailable || error instanceof InvocationRejected;
  const session = writerSession(config.deployment, alert);
  const ownerId = digest([config.deployment, randomUUID()]);
  const participants = ["gate", "approvals", "channel", "controller", "reporter", "intake"];
  const acquired = new Map();
  const frozen = new Set();
  let resuming = false;
  const close = (results = []) => {
    // In-flight supervisor callbacks may still use these leases. Retire
    // ingress first, but keep every lock until that session can close.
    try {
      session.close();
      requireValid(!resuming, "IN_FLIGHT");
      results.push(Object.freeze({ role: "supervisor", ownerId, status: "closed" }));
    } catch (error) {
      results.push(Object.freeze({ role: "supervisor", ownerId, status: "unknown", cause: error }));
      for (const role of [...acquired.keys()].reverse())
        results.push(Object.freeze({ role, ownerId, status: "retained" }));
      throw error;
    }
    let failed;
    const release = (role, operation) => {
      try {
        operation();
        results.push(Object.freeze({ role, ownerId, status: "closed" }));
      } catch (error) {
        failed ??= error;
        results.push(Object.freeze({ role, ownerId, status: "unknown", cause: error }));
      }
    };
    for (const [name, lease] of [...acquired].reverse()) release(name, () => lease.close());
    if (failed) throw failed;
  };
  const peers = [];
  const guard = () => {
    session.guard();
    for (const lease of acquired.values()) lease.guard();
    for (const live of peers) live();
  };
  const bind = (fn) => session.bind((...args) => {
    guard();
    const result = fn(...args);
    if (typeof result?.then === "function") return Promise.resolve(result).then((value) => { guard(); return value; });
    guard();
    return result;
  });
  const project = (object, names) => Object.freeze(Object.fromEntries(
    names.split(" ").map((name) => [name, bind(object[name])])));
  const abort = (primary) => {
    let failed;
    const handles = [];
    const withdrawals = [];
    try { close(handles); } catch (error) { failed = error; }
    for (const role of frozen) {
      let status = "unknown";
      let cause;
      try {
        const reply = supervision.abort(role, ownerId);
        status = reply === true ? "confirmed" : reply === false ? "refused" : "unknown";
        requireValid(reply === true, "HANDOFF_UNCERTAIN");
      } catch (error) { failed ??= error; cause = error; }
      withdrawals.push(Object.freeze({ role, ownerId, status, ...(cause ? { cause } : {}) }));
    }
    // Keep evidence and rollback acknowledgements separate. A refusal or
    // lost reply cannot erase a conflict already read at the original ID.
    if (ownedFailure(primary)) {
      Object.defineProperty(primary, "rollback", { value: Object.freeze({ ownerId,
        handles: Object.freeze(handles), withdrawals: Object.freeze(withdrawals) }) });
      throw primary;
    }
    if (failed) throw failed;
    throw primary;
  };
  try {
    for (const role of participants) {
      let confirmed;
      try { confirmed = supervision.freeze(role, ownerId); }
      catch (error) { if (error instanceof TransportUnknown) frozen.add(role); throw error; }
      requireValid(confirmed === true, "IN_FLIGHT");
      frozen.add(role);
    }
    const take = (name, dependencies = {}) => {
      const lease = owners[name].open(dependencies, ownerId);
      requireValid(lease.ownerId === ownerId, "OWNER");
      acquired.set(name, lease);
      return lease;
    };
    const gate = take("gate");
    const grants = take("approvals", { registerRetry: gate.registerRetry });
    const captureGrants = Object.freeze(Object.fromEntries(["lookup", "record"]
      .map((name) => [name, grants[name].bind(grants)])));
    const channel = take("channel", { approvals: captureGrants });
    const status = bind(gate.status);
    const controller = { gate: project(gate, "status candidate begin complete freeze retryPending"),
      ...project(channel, "delivery highWater"), settle: bind(grants.settle) };
    const signer = { channel: project(channel, "highWater original"),
      approvals: project(grants, "all"), status };
    function checkOrder(request, sequence, held) {
      const key = request.request;
      const index = digest(key);
      if (!Object.hasOwn(gate.inspect().retries ?? {}, index)) {
        requireValid(held && !sequence && !grants.lookup(key), "RETRY_ORDER");
        return;
      }
      const saved = gate.inspect().retries[index];
      requireValid(gate.retryPending(key, digest(request)) === true &&
        Number.isSafeInteger(saved.sequence) && saved.sequence >= 0 &&
        saved.sequence < (sequence ?? channel.highWater() + 1) &&
        (!held || saved.sequence <= held.sequence), "RETRY_ORDER");
    }

    // No ACK or general admission until all originals, first decisions,
    // grants and signed headers agree. Never replace an absent first decision
    // after close, or infer its value from a sequence or wall clock.
    function replay(job, entry, pending, settled) {
      const held = status(job.key);
      const target = entry.plan.task_id;
      const state = applied();
      requireValid(Object.keys(gate.inspect()).every((key) => key === "retries" || key === job.key && held) &&
        (!held || !held.conflict && held.task === target && gate.candidate(target) === job.key &&
        Number.isSafeInteger(held.sequence) && held.sequence >= 0 && held.sequence <= state.sequence), "UNRESOLVED");
      const facts = sourceFacts(channel, state.origin, job, config, keys);
      const ids = new Set(pending.map((p) => p.delivery));
      requireValid(ids.size === pending.length && state.received <= facts.size &&
        new Set(facts.headers.map((header) => header.delivery)).size === facts.size &&
        Object.keys(state.outcomes).every((key) => ids.has(key)) &&
        Object.values(state.inbox).every(({ record }) => ids.has(record.delivery) &&
          facts.controls.get(record.delivery)?.signature === state.inbox[record.sequence]?.signature), "GAP");
      for (const record of facts.headers) {
        const prior = state.deliveries[record.delivery];
        requireValid(prior ? prior.sequence === record.sequence && prior.header === digest(record) :
          ids.has(record.delivery) && record.sequence > state.sequence, "DELIVERY_GAP");
      }
      const decisions = new Set(pending.map((p) => digest(p.delivery)));
      for (const intent of grants.all()) {
        const key = intent.request.request;
        requireValid(ids.has(key) || facts.controls.has(key) && intent.status !== "pending", "GRANT_GAP");
        if (intent.request.action === "retry") decisions.add(digest(key));
      }
      requireValid(Object.keys(gate.inspect().retries ?? {}).every((key) => decisions.has(key)), "RETRY_ORDER");
      for (const [key, { request, record }] of facts.controls) {
        const intent = grants.lookup(key);
        requireValid(intent && intent.at === time(record.captured_at) && intent.fingerprint === record.digest &&
          digest(intent.request) === digest(request), "GRANT_GAP");
        if (request.action === "retry") {
          requireValid(gate.retryPending(key, digest(request)) === intent.reportPending, "RETRY_ORDER");
          if (intent.reportPending) checkOrder(request, record.sequence, null);
        }
      }
      let last = 0;
      const missing = [];
      for (const { delivery, fingerprint } of pending) {
        const envelope = archive.get(delivery);
        requireValid(envelope?.delivery === delivery && digest(envelope) === fingerprint, "ORIGINAL");
        const intent = grants.lookup(delivery);
        const request = receive(envelope, config, keys, intent?.at ?? now());
        requireValid(request.action === "retry" && request.subject === target &&
          request.tested_sha === entry.plan.tested_sha, "SUBJECT");
        const prior = facts.controls.get(delivery)?.record;
        checkOrder(request, prior?.sequence, held);
        if (intent) requireValid(intent.reportPending === true && intent.fingerprint === fingerprint &&
          digest(intent.request) === digest(request) && (intent.status === "pending" ||
          prior && intent.status === "rejected" && (intent.rejected === "REPORT_PENDING" || intent.rejected === "EXPIRED" &&
            time(intent.request.authorization.record.expires_at) <= time(intent.decided_at))), "GRANT_GAP");
        if (!prior) {
          requireValid(!settled, "GAP");
          missing.push({ envelope, fingerprint });
          continue;
        }
        requireValid(!missing.length && prior.sequence > last && prior.digest === fingerprint, "GAP");
        last = prior.sequence;
        if (settled) {
          const { record, signature } = facts.controls.get(delivery);
          const { rejected, decided_at, outcome } = intent;
          requireValid(intent.status === "rejected" && (rejected === "REPORT_PENDING" || rejected === "EXPIRED" &&
            time(intent.request.authorization.record.expires_at) <= time(decided_at)) &&
            state.deliveries[delivery]?.rejection === rejected && time(decided_at) >= intent.at &&
            outcome === digest({ record, signature, rejected, decided_at }), "INTENT");
        }
      }
      for (const { envelope, fingerprint } of missing) channel.capture(envelope, fingerprint, config.deployment);
      if (settled) checkPrefix(facts, null, state);
    }

    const pending = structuredClone(archive.pending());
    requireValid(Array.isArray(pending), "UNRESOLVED");
    let phase = "idle";
    let target;
    let controllerStarted = false;
    /** @type {string | undefined} */
    let controllerCandidate;
    /** @type {any} */
    let controllerCompletion;
    const startController = (connection, request = /** @type {any} */ (undefined)) => {
      peers.push(connection.live);
      controllerStarted = true;
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      const permit = digest(randomUUID());
      controllerCompletion = { promise, resolve, finished: false, connection, permit, binding: request && Object.freeze({ ...request }) };
      return Object.freeze({ permit });
    };
    let outcome;
    const sameTarget = (taskId, checkId) => target?.taskId === taskId && target.checkId === checkId;
    const recovery = Object.freeze({
      guard,
      matches: bind((job) => Object.values(job.history).some((rows) =>
        sameTarget(rows.at(-1)?.plan.task_id, rows.at(-1)?.check_run_id)) &&
        isDeepStrictEqual(applied().jobs[job.key], job)),
      verify: bind((job, entry, settled) => {
        requireValid(entry.plan.task_id === target?.taskId && entry.check_run_id === target.checkId, "BINDING");
        requireValid(isDeepStrictEqual(archive.pending(), pending), "DELIVERY_GAP");
        replay(job, entry, pending, settled);
        if (controllerCandidate === undefined) {
          requireValid(entry.plan.candidate_key === job.key && isDeepStrictEqual(applied().jobs[job.key], job), "BINDING");
          controllerCandidate = job.key;
        }
      }),
      begin: bind((connection, expected, taskId, checkId, request = /** @type {any} */ (undefined)) => {
        requireValid(digest(config) === digest(expected) && sameTarget(taskId, checkId), "GRANT");
        if (request !== undefined) {
          requireValid(request.deployment === config.deployment && request.ownerId === ownerId &&
            request.taskId === taskId && request.checkId === checkId && hex(request.candidateKey), "BINDING");
          // Reserve only a target independently read from the witnessed book.
          // This precedes taking its lock, so a repeat cannot race that lock.
          if (controllerCandidate === undefined) {
            const state = applied();
            validate(state, config, keys);
            const entry = Object.values(state.jobs).flatMap((job) => scopes.map((scope) => job.history[scope].at(-1)))
              .find((row) => row.plan.task_id === taskId);
            const job = state.jobs[entry?.plan.candidate_key];
            requireValid(!state.slot && !state.quarantine && job && !job.stale && !job.conflict && !job.revocation &&
              entry.plan.selected && entry.report && entry.report.conclusion !== "success" &&
              (!entry.lease || entry.result.cleanup_digest) && entry.check_run_id === checkId && job.key === request.candidateKey, "BINDING");
            controllerCandidate = job.key;
          }
          requireValid(request.candidateKey === controllerCandidate, "BINDING");
          if (phase === "active") return false;
          if (controllerStarted) return "IN_FLIGHT";
          requireValid(phase === "running", "IN_FLIGHT");
          return startController(connection, request);
        }
        if (phase === "active") return false;
        requireValid(phase === "running" && !controllerStarted, "IN_FLIGHT");
        return startController(connection);
      }),
      // A terminal receipt may arrive after ordinary ingress was retired.
      // It cannot start work or release leases; only wake this owner's wait.
      ended(connection, expected, taskId, checkId, permit, terminal) {
        requireValid(digest(config) === digest(expected) && sameTarget(taskId, checkId) &&
          controllerCompletion && !controllerCompletion.finished && hex(permit) &&
          connection === controllerCompletion.connection && permit === controllerCompletion.permit && terminal, "BINDING");
        const release = terminal.release;
        requireValid(["confirmed", "not_acquired", "unknown"].includes(release?.status), "BINDING");
        requireValid(release.status === "not_acquired" || hex(release.writer), "BINDING");
        requireValid(Array.isArray(release.locks) && release.locks.length <= 2 &&
          release.locks.every((row) => row && [Object.prototype, null].includes(Object.getPrototypeOf(row)) &&
            Reflect.ownKeys(row).length === 2 && ["resource", "status"].every((key) =>
              Object.hasOwn(Object.getOwnPropertyDescriptor(row, key) ?? {}, "value")) &&
            ["main", "recovery"].includes(row.resource) && ["unknown", "confirmed"].includes(row.status)) &&
          new Set(release.locks.map((row) => row.resource)).size === release.locks.length, "BINDING");
        const summary = release.locks.length ? (release.locks.some((row) => row.status === "unknown") ? "unknown" : "confirmed") : "not_acquired";
        requireValid(release.status === summary, "BINDING");
        const snapshot = Object.freeze({ ...release, locks: Object.freeze(release.locks.map((row) => Object.freeze({ ...row }))) });
        if (!controllerCompletion.terminal) {
          requireValid(["completed", "rejected"].includes(terminal.status), "BINDING");
          controllerCompletion.terminal = Object.freeze({ status: terminal.status, error: terminal.error });
          controllerCompletion.firstRelease = snapshot;
          controllerCompletion.releaseHistory = Object.freeze([]);
        } else {
          requireValid(Reflect.ownKeys(terminal).length === 1 && Object.hasOwn(terminal, "release") &&
            controllerCompletion.release.status === "unknown" && release.writer === controllerCompletion.release.writer &&
            release.locks.length === controllerCompletion.firstRelease.locks.length &&
            controllerCompletion.release.locks.every((before) => release.locks.some((row) => row.resource === before.resource &&
              (before.status === "unknown" || row.status === "confirmed"))) &&
            release.locks.some((row) => row.status === "confirmed" && controllerCompletion.release.locks.some((before) =>
              before.resource === row.resource && before.status === "unknown")), "BINDING");
        }
        controllerCompletion.release = snapshot;
        controllerCompletion.releaseHistory = Object.freeze([...controllerCompletion.releaseHistory, snapshot]);
        if (release.status !== "unknown") {
          controllerCompletion.finished = true;
          controllerCompletion.resolve(Object.freeze({ ...controllerCompletion.terminal, release: controllerCompletion.release }));
        }
        return Object.freeze({ first: controllerCompletion.firstRelease, current: snapshot, history: controllerCompletion.releaseHistory });
      },
    });

    function freezeConflict(proof, job, state) {
      const conflict = new ReadbackConflict(proof.taskId, proof.checkId);
      /** @type {{status: string, cause?: unknown}} */
      let freeze = { status: "confirmed" };
      try {
        if (!gate.status(job.key)) gate.begin(job.key, target.taskId, state.sequence);
        gate.freeze(job.key, target.taskId);
      } catch (cause) { freeze = { status: "unknown", cause }; }
      Object.defineProperty(conflict, "freeze", { value: Object.freeze(freeze) });
      return conflict;
    }

    // A controller's durable registration is a reason to diagnose, never
    // authority to commit. Even a matching GET here always ends in failure.
    async function registeredConflict(services, original) {
      requireValid(digest(config) === digest(services.config), "GRANT");
      let state;
      try { state = structuredClone(applied()); }
      catch (error) { throw new ControlWitnessUnavailable(original, error, target.taskId, target.checkId); }
      try { validate(state, config, keys); }
      catch (error) { throw new LedgerInvalid(error); }
      const job = Object.values(state.jobs).find((job) => job.conflict === target.taskId);
      const entry = job && Object.values(job.history).map((rows) => rows.at(-1))
        .find((entry) => entry.plan.task_id === target.taskId && entry.check_run_id === target.checkId);
      if (!entry?.conflict || !entry.plan.selected || !entry.report || entry.report.conclusion === "success" ||
        entry.lease && !entry.result?.cleanup_digest || state.slot || state.quarantine) return null;
      const rejected = new RegisteredConflict(original, target.taskId, target.checkId);
      try {
        const versions = new Map([...acquired.values()].map((lease) => [lease, lease.version()]));
        const stable = () => {
          guard();
          services.guard();
          requireValid(isDeepStrictEqual(applied(), state), "DELIVERY_GAP");
          for (const [lease, version] of versions) requireValid(lease.version() === version, "VERSION");
        };
        await readCheck({ github: { get: services.github.get }, guard: stable }, entry);
        Object.defineProperty(rejected, "verification", { value: Object.freeze({ status: "matched" }) });
      } catch (error) {
        const proof = closedFailure(error);
        if (proof?.source === "check" && proof.taskId === target.taskId && proof.checkId === target.checkId &&
          proof.candidateKey === job.key) return freezeConflict(proof, job, state);
        Object.defineProperty(rejected, "verification", { value: Object.freeze({ status: "unknown", cause: error }) });
      }
      return rejected;
    }

    // Independent, witnessed control readback and fresh Check/audit facts.
    // Neither the controller result nor its ability to call verify is proof.
    async function confirm(services) {
      requireValid(digest(config) === digest(services.config), "GRANT");
      const state = structuredClone(applied());
      try { validate(state, config, keys); }
      catch (error) { throw new LedgerInvalid(error); }
      const entry = Object.values(state.jobs).flatMap((job) => scopes.map((scope) => job.history[scope].at(-1)))
        .find((row) => row.plan.task_id === target.taskId);
      const job = state.jobs[entry?.plan.candidate_key];
      requireValid(!state.slot && !state.quarantine && job && !job.stale && !job.conflict &&
        !job.revocation && entry.plan.selected && entry.report && entry.report.conclusion !== "success" &&
        (!entry.lease || entry.result.cleanup_digest) && entry.check_run_id === target.checkId, "UNRESOLVED");
      const versions = new Map([...acquired.values()].map((lease) => [lease, lease.version()]));
      const stable = () => {
        guard();
        services.guard();
        requireValid(isDeepStrictEqual(archive.pending(), pending) &&
          isDeepStrictEqual(applied(), state), "DELIVERY_GAP");
        for (const [lease, version] of versions) requireValid(lease.version() === version, "VERSION");
      };
      stable();
      replay(job, entry, pending, true);
      requireValid(!status(job.key), "UNRESOLVED");
      const reader = { config, keys, now: services.now, guard: stable, git: services.git,
          github: { get: services.github.get, write: null }, authority: services.authority,
          sequence: () => state.sequence };
      try {
        await readClosed(reader, entry);
      } catch (error) {
        const proof = closedFailure(error);
        if (proof?.taskId === target.taskId && proof.checkId === target.checkId && proof.candidateKey === job.key) {
          if (closedBy(error, reader) && proof.source === "audit") throw new AuditInvalid(error instanceof Error ? error.cause : error, proof);
          if (closedBy(error, reader) && proof.source === "audit_unverified")
            throw new AuditUnverified(error instanceof Error ? error.cause : error, proof);
          if (proof.source !== "check") throw error;
          throw freezeConflict(proof, job, state);
        }
        throw error;
      }
      stable();
      replay(job, entry, pending, true);
      requireValid(!status(job.key), "UNRESOLVED");
      const verified = () => {
        stable();
        requireValid(!status(job.key), "UNRESOLVED");
      };
      verified();
      return { verified, versions, candidateKey: job.key };
    }

    async function resume({ taskId, checkId, services, invoke }) {
      // Rejected duplicates never own rollback, including during activation.
      requireValid(hex(taskId) && id(checkId), "UNRESOLVED");
      if (phase === "active" && sameTarget(taskId, checkId)) { guard(); return structuredClone(outcome); }
      requireValid(phase === "idle", ["running", "committed"].includes(phase) ? "IN_FLIGHT" : "RETIRED");
      phase = "running";
      resuming = true;
      target = { taskId, checkId };
      let executionError;
      let commandFailure;
      let observedRunning = false;
      const invocation = Object.freeze({ ownerId, taskId, checkId });
      async function reject(error) {
        const local = error instanceof Error ? controllerRefusals.get(error) : undefined;
        let proof = local?.invocation === invocation ? local.proof : undefined;
        if (error instanceof ControllerAuditRefusal) {
          requireValid(error.controller.deployment === config.deployment && error.controller.ownerId === ownerId &&
            error.controller.taskId === taskId && error.controller.checkId === checkId, "BINDING");
          proof = { ...error.controller, source: "audit" };
        }
        if (proof?.source === "audit" && proof.taskId === taskId && proof.checkId === checkId)
          throw new ControllerAuditInvalid(error, proof);
        if (error instanceof Error && error.message === "AUDIT_INVALID") {
          if (controllerCompletion?.terminal?.status === "rejected" && controllerCompletion.terminal.error === error)
            throw new InvocationRejected(error, "UNAUTHENTICATED_REJECTION");
          throw new Error("UNAUTHENTICATED_REJECTION", { cause: error });
        }
        if (error instanceof Error && error.message === "REPORT_CONFLICT") {
          const failure = await registeredConflict(services, error);
          if (failure) {
            if (failure instanceof ReadbackConflict) Object.defineProperty(failure, "cause", { value: error });
            throw failure;
          }
        }
        throw error;
      }
      try {
        try {
          let response;
          let rejected = false;
          let deliveryError;
          try { response = await controllerCalls.run(invocation, invoke); }
          catch (error) { rejected = true; deliveryError = error; }
          const waiting = response && typeof response === "object" ? waitingReplies.get(response) : undefined;
          const releasing = response && typeof response === "object" ? releaseReplies.get(response) : undefined;
          // Even an invalid reply cannot withdraw a still-running original.
          // Only ended from the admitted controller, after its lock closes,
          // can settle this promise. No timer or Check read implies exit.
          observedRunning = !!controllerCompletion && !controllerCompletion.finished;
          const terminal = controllerCompletion && await controllerCompletion.promise;
          if (waiting) requireValid(waiting.deployment === config.deployment && waiting.ownerId === ownerId &&
            waiting.taskId === taskId && waiting.checkId === checkId && waiting.candidateKey === controllerCandidate && terminal, "BINDING");
          else requireValid(response?.status !== "in_flight", "BINDING");
          if (releasing) requireValid(releasing.deployment === config.deployment && releasing.ownerId === ownerId &&
            releasing.taskId === taskId && releasing.checkId === checkId && releasing.candidateKey === controllerCandidate &&
            terminal?.status === "completed" && terminal.release.status === "confirmed" && releasing.writer === terminal.release.writer, "BINDING");
          else requireValid(response?.status !== "release_pending", "BINDING");
          const failedCommand = deliveryError instanceof Error ? commandFailures.get(deliveryError) : undefined;
          if (failedCommand && terminal) {
            requireValid(controllerCompletion.binding && ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"]
              .every((name) => failedCommand[name] === controllerCompletion.binding[name]), "BINDING");
            commandFailure = deliveryError;
            if (terminal.status === "rejected") throw terminal.error;
          }
          if (rejected && !(deliveryError instanceof TransportUnknown)) throw deliveryError;
          if (terminal?.status === "rejected" && !(deliveryError instanceof TransportUnknown)) throw terminal.error;
          if (rejected) throw deliveryError;
        }
        catch (error) {
          if (!(error instanceof TransportUnknown)) await reject(error);
          executionError = error;
          // Independent reconciliation owns this unknown delivery. A late
          // controller retry must not start another operation alongside it.
          controllerStarted = true;
          if (controllerCompletion?.terminal?.status === "rejected") {
            const failure = await registeredConflict(services, observedRunning ? controllerCompletion.terminal.error : executionError);
            if (failure) {
              if (failure instanceof ReadbackConflict) Object.defineProperty(failure, "cause", { value: executionError });
              throw failure;
            }
            await reject(controllerCompletion.terminal.error);
          }
        }
        let confirmed;
        try {
          if (executionError) {
            const failure = await registeredConflict(services, executionError);
            if (failure) throw failure;
          }
          confirmed = await confirm(services);
        }
        catch (error) {
          if (error instanceof ReadbackConflict || error instanceof LedgerInvalid || error instanceof AuditInvalid || error instanceof AuditUnverified ||
            error instanceof RegisteredConflict || error instanceof ControlWitnessUnavailable) {
            if (executionError) Object.defineProperty(error,
              error instanceof ReadbackConflict || error instanceof RegisteredConflict || error instanceof ControlWitnessUnavailable ? "cause" : "transport", { value: executionError });
            throw error;
          }
          throw executionError ?? error;
        }
        // Each real holder rejects writes before checking its expected head.
        // Keep all three sealed through the group decision, including the
        // last sequential read. Release only after that decision is fixed.
        requireValid(controllerCandidate === undefined || controllerCandidate === confirmed.candidateKey, "BINDING");
        const release = [];
        for (const [lease, version] of confirmed.versions) release.push(lease.seal(version));
        for (const role of participants) {
          confirmed.verified();
          requireValid(supervision.activate(role, ownerId) === true, "IN_FLIGHT");
        }
        confirmed.verified();
        phase = "committed";
        controllerCandidate = confirmed.candidateKey;
        for (const unseal of release.reverse()) unseal();
        outcome = { reconciled: true, taskId, checkId };
        phase = "active";
        return structuredClone(outcome);
      } catch (cause) {
        // Normalize before adding any diagnostics, but only preserve a
        // terminal refusal from this admitted invocation. Plain failures
        // without that authority retain their existing fail-closed path.
        const error = !ownedFailure(cause) && controllerCompletion?.terminal?.status === "rejected" &&
          controllerCompletion.terminal.error === cause ? new InvocationRejected(cause) : cause;
        if (ownedFailure(error) && error instanceof Error && commandFailure && !Object.hasOwn(error, "commandFailure"))
          Object.defineProperty(error, "commandFailure", { value: commandFailure });
        if (ownedFailure(error) && error instanceof Error && controllerCompletion?.firstRelease && !Object.hasOwn(error, "termination"))
          Object.defineProperty(error, "termination", { value: Object.freeze({ status: controllerCompletion.terminal.status,
            firstRelease: controllerCompletion.firstRelease, release: controllerCompletion.release,
            releaseHistory: controllerCompletion.releaseHistory }) });
        if (ownedFailure(error) && executionError && error instanceof Error && error !== executionError && !Object.hasOwn(error, "transport"))
          Object.defineProperty(error, "transport", { value: executionError });
        if (ownedFailure(error) && executionError && controllerCompletion?.terminal?.status === "rejected" && error instanceof Error &&
          error !== controllerCompletion.terminal.error && !Object.hasOwn(error, "rejection"))
          Object.defineProperty(error, "rejection", { value: controllerCompletion.terminal.error });
        outcome = undefined;
        phase = "aborted";
        // The owning resume has finished its work before its own rollback.
        // Public close during any preceding await still retains all leases.
        resuming = false;
        abort(error);
      } finally { resuming = false; }
    }
    return {
      close, signer, resume,
      controller(witness) {
        requireValid(witness.role === "controller" && witness.deployment === config.deployment &&
          typeof witness.ordinary === "function", "SESSION");
        const live = witness.ordinary(() => {});
        const ordinary = (fn) => bind((...args) => {
          live();
          const value = fn(...args);
          if (typeof value?.then === "function") return Promise.resolve(value).then((result) => { live(); return result; });
          live(); return value;
        });
        const connection = Object.freeze({ live });
        const connectedRecovery = Object.freeze({ ...recovery,
          guard: ordinary(guard), matches: ordinary(recovery.matches), verify: ordinary(recovery.verify),
          begin: ordinary((expected, taskId, checkId, request = undefined) => recovery.begin(connection, expected, taskId, checkId, request)),
          ended: (expected, taskId, checkId, permit, terminal) => recovery.ended(connection, expected, taskId, checkId, permit, terminal),
        });
        return { ...Object.fromEntries(Object.entries(controller).filter(([name]) => name !== "gate")
          .map(([name, fn]) => [name, ordinary(fn)])),
          gate: Object.freeze(Object.fromEntries(Object.entries(controller.gate).map(([name, fn]) => [name, ordinary(fn)]))),
          witness: { role: witness.role, deployment: witness.deployment, failed: witness.failed,
            retired: witness.retired, ordinary,
            head: ordinary(witness.head), commit: ordinary(witness.commit), recovery: connectedRecovery } };
      },
      reporter: { gate: project(gate, "candidate status freeze") },
      withdrawals: Object.freeze({ check: grants.check }),
      intake: project(channel, "capture header"),
      bind,
    };
  } catch (error) { abort(error); }
}

// Runs at the controller holder. Only that holder opens the control book.
export async function resumeControl({ directory, witness, services, taskId, checkId, ports }) {
  const { config } = services;
  const recovery = witness.recovery;
  requireValid(recovery && hex(taskId) && id(checkId), "UNRESOLVED");
  const binding = controllerExports.getStore()?.binding;
  requireValid(!binding || binding.deployment === config.deployment && binding.taskId === taskId && binding.checkId === checkId, "BINDING");
  let admission;
  if (binding) {
    const repeated = recovery.begin(config, taskId, checkId, binding);
    if (repeated === false) return { reconciled: true, taskId, checkId };
    if (repeated === "IN_FLIGHT") {
      const error = new Error("IN_FLIGHT");
      controllerWaits.set(error, controllerExports.getStore());
      throw error;
    }
    admission = repeated;
  } else {
    admission = recovery.begin(config, taskId, checkId);
    if (admission === false) return { reconciled: true, taskId, checkId };
  }
  requireValid(hex(admission?.permit), "BINDING");
  /** @type {{status: string, error: unknown, release: {status: string, writer?: string}} | undefined} */
  let terminal;
  try {
    await locked(directory, config, async (state, save, current) => {
      const entry = Object.values(state.jobs).flatMap((job) => scopes.map((s) => job.history[s].at(-1)))
        .find((item) => item.plan.task_id === taskId);
      const job = state.jobs[entry?.plan.candidate_key];
      // Recheck the signed reservation against the witnessed controller book
      // before business work. Repeats were classified before taking this lock.
      if (binding) {
        requireValid(job && binding.candidateKey === job.key, "BINDING");
      }
      requireValid(!state.slot && !state.quarantine && job && !job.stale && !job.conflict &&
        !job.revocation && entry.plan.selected && entry.report && entry.report.conclusion !== "success" &&
        (!entry.lease || entry.result.cleanup_digest) && id(checkId) && entry.check_run_id === checkId, "UNRESOLVED");
      const guard = () => {
        recovery.guard();
        services.guard();
        requireValid(current() && recovery.matches(job) === true, "ROLLBACK");
      };
      const reader = { ...ports, config, keys: services.keys, now: services.now, guard, git: services.git,
        github: { get: services.github.get, write: null }, authority: services.authority,
        sequence: () => state.sequence, caughtUp: () => state.sequence === ports.highWater() &&
          !Object.keys(state.outcomes).length && !Object.keys(state.inbox).length };
      guard();
      recovery.verify(job, entry, false);
      await drain(state, save, reader, ports.highWater());
      guard();
      recovery.verify(job, entry, true);
      try {
        if (ports.gate.status(job.key)) await reconcile(reader, entry, () => {
          guard();
          save();
          guard();
          recovery.verify(job, entry, true);
        });
        else await readClosed(reader, entry);
      } catch (error) {
        const proof = closedFailure(error);
        const invocation = controllerCalls.getStore();
        const ownedAudit = error instanceof Error && closedBy(error, reader) && proof?.source === "audit" &&
          proof.taskId === taskId && proof.checkId === checkId && proof.candidateKey === job.key;
        // The controller knows its own reader even in a separate process.
        // Only same-process adoption additionally needs this invoke identity.
        if (ownedAudit) {
          Object.defineProperties(error, { source: { value: "controller" }, stage: { value: proof.stage } });
          if (invocation) controllerRefusals.set(error, { invocation, proof });
          const exported = controllerExports.getStore();
          const binding = exported?.binding;
          if (binding?.deployment === config.deployment && binding.taskId === taskId && binding.checkId === checkId &&
            binding.candidateKey === job.key) exported.failure = { error, proof };
        }
        if (entry.conflict) {
          job.conflict = taskId;
          /** @type {{status: string, cause?: unknown}} */
          let registration = { status: "confirmed" };
          try { save(); }
          catch (cause) {
            if (!ownedAudit) throw cause;
            registration = { status: "unknown", cause };
          }
          if (ownedAudit) Object.defineProperty(error, "registration", { value: Object.freeze(registration) });
        }
        throw error;
      }
      guard();
      recovery.verify(job, entry, true);
      requireValid(!ports.gate.status(job.key) && entry.check_run_id === checkId, "UNRESOLVED");
    }, undefined, witness, services.keys, (observed) => { terminal = observed; });
  } catch (error) {
    const call = controllerExports.getStore();
    if (error instanceof Error && call && terminal?.status === "completed" && terminal.release.status === "unknown" &&
      hex(terminal.release.writer)) releaseErrors.set(error, { call, writer: terminal.release.writer });
    throw error;
  } finally { recovery.ended(config, taskId, checkId, admission.permit, terminal); }
  return { reconciled: true, taskId, checkId };
}

// The plan/history is a proposal. The other sources MUST be separate from
// the proposal and from the Checks being verified.
export function issueCheckpoint(request, sources) {
  const { config, keys, now, proposal, channel, approvals, measures, reports, origin, seal, schedule } = sources;
  const job = structuredClone(proposal(request));
  validateJob(job, config, keys);
  const facts = sourceFacts(channel, origin, job, config, keys);
  if (job.request.event === "schedule") {
    requireValid(isDeepStrictEqual(schedule(job.delivery), job.request), "CLOCK");
    facts.delivery = { id: job.delivery, key: job.key, fingerprint: digest(job.delivery) };
  }
  const gate = reports.status(job.key);
  requireValid(facts.delivery && !job.revocation && !job.conflict && !gate?.conflict, "FROZEN");
  requireValid(!gate || request.purpose === "report" && gate.task === request.target, "UNRESOLVED");
  const controls = approvals.all();
  for (const { request: req, at } of controls) approval(req, config, keys, at);
  const requests = new Map(controls.map((row) => [row.request.request, row]));
  const relevant = new Set([job.key, ...Object.values(job.history).flat().map((e) => e.plan.task_id)]);
  for (const { request: control, record } of facts.controls.values()) {
    const row = requests.get(control.request);
    requireValid(row && row.at === time(record.captured_at) && row.fingerprint === record.digest &&
      digest(row.request) === digest(control), "GRANT_GAP");
  }
  for (const row of controls) {
    if (row.request.action === "retry" && row.status === "effective") requireValid(row.reportPending === false, "RETRY_ORDER");
    const local = relevant.has(row.request.subject) && row.request.tested_sha === job.request.tested_sha;
    if (local) {
      requireValid(row.request.action !== "revoke", "REVOKED");
      if (row.request.action === "cancel" && row.status === "pending" && gate) throw new Error("REVOKED");
    }
    const source = facts.controls.get(row.request.request);
    requireValid(source && ["effective", "rejected"].includes(row.status) &&
      row.status === (row.rejected ? "rejected" : "effective") && time(row.decided_at) >= row.at &&
      row.outcome === digest({ record: source.record, signature: source.signature, rejected: row.rejected,
        decided_at: row.decided_at }), local ? "CONTROL_PENDING" : "DELIVERY_GAP");
  }
  function authorized(grant) {
    if (!grant) return;
    const { accepted_at, ...req } = grant;
    const row = requests.get(req.request);
    requireValid(row?.status === "effective" && digest(row.request) === digest(req) &&
      accepted_at === (req.action === "cancel" ? utc(row.at) : row.decided_at), "GRANT_GAP");
  }
  authorized(job.grant);
  const latest = {};
  for (const scope of scopes) {
    const history = job.history[scope];
    for (const [index, item] of history.entries()) {
      const plan = task(job.candidate, scope, index + 1);
      authorized(item.authorization);
      authorized(item.cancellation);
      const retry = controls.some(({ request: r, status }) => status === "effective" && r.action === "retry" &&
        r.subject === plan.task_id && r.tested_sha === plan.tested_sha);
      requireValid(retry === (index + 1 < history.length), "GENERATION");
      const revoked = controls.some(({ request: r }) => r.action === "revoke" &&
        r.subject === job.key && r.tested_sha === plan.tested_sha);
      const cancelled = controls.some(({ request: r }) => r.action === "cancel" &&
        r.subject === plan.task_id && r.tested_sha === plan.tested_sha);
      requireValid(!revoked && (!cancelled || item.cancel && item.cancellation && item.result?.reason !== "PASS"), "REVOKED");
      const run = reports.get(plan.task_id);
      if (run) requireValid(id(run.id) && run.app === plan.app_id && run.sha === plan.tested_sha &&
        run.name === plan.name && run.task_id === plan.task_id, "CHECK_ID");
      if (item.check_run_id) requireValid(run?.id === item.check_run_id, "CHECK_ID");
      if (item.report) requireValid(run?.summary === item.report.summary_digest &&
        run.conclusion === item.report.conclusion && run.status === "completed", "READBACK");
      const result = item.result;
      if (run?.status === "completed") {
        requireValid(result && run.conclusion === conclusions[result.reason] &&
          run.summary === digest(JSON.stringify(summary(plan, result))), "READBACK");
      } else if (run) requireValid(run.status === "in_progress" && run.conclusion === null, "PENDING");
      // Null explicitly attests no pending recovery. Absence or an
      // unavailable history must not bypass recovery checks by omission.
      const pending = sources.recovery(plan.task_id);
      requireValid(pending === null ? item.failureProof === undefined :
        pending && item.failureProof === "verified" && item.lease && result && run, "EVIDENCE_PENDING");
      let measured;
      if (item.lease && result) {
        const evidence = measures.get(plan.task_id);
        requireValid(evidence, "EVIDENCE_PENDING");
        requireValid(digest(evidence.token) === digest(item.lease) &&
          evidence.reply.binding === digest(evidence.token) && (!item.isolation ||
          isDeepStrictEqual(item.isolation, evidence.reply.isolation)), "BINDING");
        measured = terminalResult(plan, evidence.token, evidence.reply, now());
        const { binding, revoked_at, inventory, cleanup } = evidence.reply;
        if (!(cleanup && inventory?.never_claimed === true)) {
          const stop = sources.fault(binding);
          checkFence(stop, binding, time(item.lease.issued_at), now());
          requireValid(revoked_at <= stop.at && (!cleanup || stop.at <= time(cleanup.verified_at)), "FENCE");
        }
        if (pending) {
          const at = verifyFailure(pending, evidence.reply, measured, now());
          requireValid(pending.check_run_id === run.id && isDeepStrictEqual(pending.plan, plan) &&
            item.completed_at === pending.completed_at && item.revoked?.at === at &&
            item.first_reason === measured.first_reason && isDeepStrictEqual(item.observation, evidence.reply.observation),
            "MEASUREMENT");
        }
        requireValid(measured.first_reason !== "CANCELLED" || cancelled, "UNSIGNED_CANCEL");
        for (const field of ["execution", "exit_code", "signal", "cleanup_digest", "receipt_digest",
          "evidence_digest", "reason", "first_reason", "started_at", "finished_at", "duration_ms"])
          requireValid(measured[field] === result[field], "MEASUREMENT");
      } else if (result) {
        requireValid(!measures.get(plan.task_id) &&
          ["CANCELLED", "QUEUE_EXPIRED", "NO_EXECUTOR", "UNMATCHED"].includes(result.reason) &&
          (result.reason !== "CANCELLED" || cancelled) && result.first_reason === result.reason &&
          result.execution === "not_started" && result.exit_code === null && result.signal === null &&
          !result.cleanup_digest && !result.receipt_digest && !result.evidence_digest && result.reason !== "PASS", "MEASUREMENT");
      }
      if (result?.reason === "UNMATCHED") requireValid(!plan.selected && !measures.get(plan.task_id), "UNMATCHED");
      if (index + 1 === history.length) latest[scope] = {
        generation: plan.generation, task_id: plan.task_id, check_run_id: run?.id ?? null,
        execution: measured?.execution ?? result?.execution ?? null, receipt_digest: measured?.receipt_digest ?? null,
        cleanup_digest: measured?.cleanup_digest ?? null,
        evidence_digest: measured?.evidence_digest ?? null,
      };
    }
  }
  if (request.purpose === "report") checkPrefix(facts, gate, sources.applied());
  const currentControls = approvals.all();
  const progress = channel.highWater();
  requireValid(isDeepStrictEqual(gate, reports.status(job.key)), "DRIFT");
  if (request.purpose === "report" && (progress > facts.size || !isDeepStrictEqual(currentControls, controls))) {
    // A new pending retry has no revocation effect. Like a pending retry
    // seen on the first read, it blocks signing until drain settles it.
    // Never ignore changes to existing rows, cancellations or revocations.
    const local = ({ request: r }) => relevant.has(r.subject) && r.tested_sha === job.request.tested_sha;
    const prior = currentControls.filter(local).filter(({ request: r, status }) =>
      !(status === "pending" && r.action === "retry" && r.subject === request.target && !requests.has(r.request)));
    requireValid(isDeepStrictEqual(prior, controls.filter(local)), "DRIFT");
    throw new Error("DELIVERY_GAP");
  }
  requireValid(progress === facts.size && isDeepStrictEqual(currentControls, controls), "DRIFT");
  const record = { ...request, deployment: config.deployment, sequence: facts.size,
    head: digest([origin, config.deployment, facts.cursor, controls, job.key, facts.delivery]),
    cursor: facts.cursor, delivery: facts.delivery, job, latest, active: true, revoked: false, complete: true,
    expires_at: utc(now() + 30_000) };
  return { record, signature: seal("checkpoint", record) };
}
