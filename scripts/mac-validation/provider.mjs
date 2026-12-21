// The installed connector authenticates the actual process. This adapter
// projects its role-specific endpoints, never the whole connection.
import { observation, sampleLimit } from "./manager.mjs";
import { requireValid, digest, hex, id, time, utc, commands, limits } from "./policy.mjs";

const fields = {
  intake: "directory witness webhook capture header read valid",
  mirror: "mirror source valid",
  guest: "input supervisor valid",
  manager: "directory witness driver socket managerKey group authorizePeer valid",
  controller: "directory witness managerKey socket mirror reader delivery highWater settle reporter gate authority valid",
  reporter: "directory witness reader writer mirror gate authority valid",
  verifier: "reader mirror authority valid",
};

export function peerGate(peerCredentials, uid, gid) {
  requireValid(typeof peerCredentials === "function" && id(uid) && id(gid), "PEER");
  return (client) => {
    try {
      const peer = peerCredentials(client);
      return peer.uid === uid && peer.gid === gid;
    } catch { return false; }
  };
}

export async function provision(role, grant, connect) {
  requireValid(Object.hasOwn(fields, role) && grant.deployment === digest(grant.manifest) &&
    grant.expiry > Date.now(), "GRANT");
  const endpoint = await connect(role, grant);
  const identity = grant.manifest.roles[role];
  requireValid(endpoint.uid === identity.uid && endpoint.role === role && endpoint.deployment === grant.deployment &&
    endpoint.valid() === true, "IDENTITY");
  const result = {};
  for (const name of fields[role].split(" ")) {
    if (name === "authorizePeer") {
      result[name] = peerGate(endpoint.peerCredentials, grant.manifest.roles.controller.uid, endpoint.group);
    } else {
      requireValid(Object.hasOwn(endpoint, name) && endpoint[name] != null, "CAPABILITY");
      result[name] = typeof endpoint[name] === "function" ? endpoint[name].bind(endpoint) : endpoint[name];
    }
  }
  if (result.witness) {
    const w = endpoint.witness;
    requireValid(w.role === role && w.deployment === grant.deployment &&
      typeof w.ordinary === "function" && typeof w.failed === "function", "SESSION");
    const ordinary = w.ordinary;
    const names = "head commit retired";
    const source = role === "manager" ? w.maintenance : w;
    requireValid(source && typeof source.head === "function" && typeof source.commit === "function", "SESSION");
    /** @type {Record<string, any>} */
    const monitored = { role, deployment: w.deployment, ordinary,
      failed: w.failed, ...Object.fromEntries(names.split(" ").filter((key) => source[key])
        .map((key) => [key, source[key].bind(source)])) };
    result.witness = monitored;
    if (role === "controller" && w.recovery) {
      monitored.recovery = Object.freeze(Object.fromEntries(["guard", "matches", "verify", "begin", "ended"].map((key) => {
        requireValid(typeof w.recovery[key] === "function", "CAPABILITY");
        return [key, w.recovery[key].bind(w.recovery)];
      })));
    }
    if (role === "manager") {
      requireValid(typeof w.safety === "function" && endpoint.deadlines?.supervised === true, "SAFETY");
      monitored.safety = w.safety;
    }
    for (const key of ["valid", "read", "capture", "header", "delivery", "highWater", "settle", "reporter", "authority"]) {
      if (typeof result[key] === "function") result[key] = ordinary(result[key]);
    }
    if (result.gate) {
      const names = role === "reporter" ? "candidate status freeze" : "status candidate begin complete freeze retryPending";
      result.gate = Object.freeze(Object.fromEntries(names.split(" ").map((key) => {
        requireValid(typeof endpoint.gate[key] === "function", "CAPABILITY");
        return [key, ordinary(endpoint.gate[key].bind(endpoint.gate))];
      })));
    }
  }
  if (role === "manager") {
    result.driver = guardedDriver(endpoint.driver, endpoint.deadlines, endpoint.inventoryReader, endpoint.withdrawals, result.witness.ordinary(() => {}));
  }
  if (role === "guest") {
    const { uid, gid, token, journal, probe } = endpoint.supervisor;
    requireValid(id(uid) && id(gid), "MONITOR");
    const { monitor, events } = guestChannel(token, journal, probe);
    result.supervisor = { uid, gid, monitor, events };
  }
  return Object.freeze(result);
}

// Runs on the independent deadline owner. An external watchdog calls sweep
// even if the socket process or its witness fails. Renew only on a real poll.
/** @param {ReturnType<typeof import("./journal.mjs").writerSession>} [session] */
export function deadlineOwner(db, now, stop, session = undefined) {
  requireValid(typeof db.saveFence === "function", "FENCE");
  const leases = db.state;
  const valid = (key) => {
    const row = leases[key];
    try { return !!row && !row.fenced && db.current() === true && now() < row.until && now() < row.hard; }
    catch { return false; }
  };
  function fence(key, cause = "WITHDRAWN") {
    const row = leases[key];
    if (!row || row.removed) return;
    // Older or damaged tombstones without a timestamp stay unverifiable.
    // Repeated sweeps may stop the VM again, never date the old fence anew.
    if (row.fenced) { stop(key); return; }
    row.fenced = true;
    const at = Math.min(now(), row.until, row.hard);
    if (at === row.hard) cause = "TIMEOUT";
    else if (at === row.until) cause = "MISSING";
    row.fault ??= { binding: key, cause, at };
    db.saveFence(() => stop(key));
  }
  return {
    arm(key, token) {
      requireValid(key === digest(token) && !leases[key], "CLAIM");
      leases[key] = { hard: time(token.expires_at), until: time(token.issued_at) + limits.heartbeat };
      db.save();
      return valid(key);
    },
    renew(key) {
      requireValid(valid(key), "DEADLINE");
      leases[key].until = now() + limits.heartbeat;
      db.save();
    },
    valid, fence,
    fault(key) {
      requireValid(db.current(), "WITNESS");
      const row = leases[key];
      requireValid(row && (!row.fenced || row.fault), "FENCE");
      // A recovery read can precede the periodic sweep. Commit the same
      // original deadline here before reporting that a lease is still live.
      if (!row.fenced && now() >= Math.min(row.until, row.hard)) fence(key);
      return structuredClone(row.fault);
    },
    disarm(key) {
      requireValid(leases[key]?.fenced, "FENCE");
      leases[key].removed = true;
      db.save();
      return true;
    },
    supervised: !!session,
    sweep: (session ? session.safety.bind(null, "STOP") : (fn) => fn)(() => {
      let failed = false;
      for (const key of Object.keys(leases)) {
        if (!valid(key) && !leases[key].removed) {
          try { fence(key, "WITNESS"); } catch { failed = true; }
        }
      }
      requireValid(!failed, "FENCE");
    }),
  };
}

export function guardedDriver(vm, deadlines, inventory, withdrawals, guard = () => {}) {
  for (const [service, methods] of [[vm, "available inventory clone start observe fenceAndDestroy"],
    [deadlines, "arm renew valid fence disarm fault"], [inventory, "list"], [withdrawals, "check"]]) {
    for (const name of methods.split(" ")) requireValid(typeof service?.[name] === "function", "DRIVER");
  }
  requireValid(inventory !== vm, "INVENTORY");
  const live = (binding) => {
    guard();
    requireValid(deadlines.valid(binding) === true, "FENCED");
    guard();
  };
  // A native worker seals wait before withdrawing execution permission. That
  // withdrawal permits only the already sealed terminal read, never renewal.
  const ended = async (key) => {
    guard();
    requireValid(vm.nativeExecution === true, "FENCED");
    const fault = deadlines.fault(key);
    const result = await vm.observe(key, true);
    requireValid(fault?.binding === key && fault.cause === "WITHDRAWN" && result.binding === key &&
      result.state === "finished" && result.run?.kind === "native-exec-wait-v1" &&
      result.run.exec_success === true && result.run.waited === true &&
      time(result.run.finished_at) <= fault.at && time(result.run.collected_at) <= fault.at, "FENCED");
    guard();
    return result;
  };
  return {
    available: () => vm.available(), inventory: () => vm.inventory(),
    ...(typeof vm.preparation === "function" ? { preparation:(...args)=>vm.preparation(...args) } : {}),
    auditInventory: (key) => inventory.list(key),
    revoked(token) {
      const value = withdrawals.check(token);
      requireValid(typeof value === "boolean", "AUTHORITY_UNAVAILABLE");
      return value;
    },
    arm: async (key, token) => { guard(); return deadlines.arm(key, token); },
    emergencyStop: (key, cause) => deadlines.fence(key, cause),
    fault: (key) => deadlines.fault(key),
    disarm: async (key) => deadlines.disarm(key),
    clone: async (key, image) => {
      live(key);
      const prepared = await vm.clone(key, image);
      live(key);
      const list = await inventory.list(key);
      requireValid(list.length === 1 && digest(list[0]) === digest(prepared.resources), "INVENTORY");
      return prepared;
    },
    start: async (key, input, source) => {
      live(key);
      const started = await vm.start(key, input, source);
      if (vm.nativeExecution && !deadlines.valid(key)) await ended(key);
      else live(key);
      return started;
    },
    observe: async (key, final = false) => {
      if (vm.nativeExecution && !deadlines.valid(key)) return ended(key);
      live(key);
      const result = await vm.observe(key, final);
      if (vm.nativeExecution && !deadlines.valid(key)) return ended(key);
      live(key);
      if (!final && result.binding === key && result.state === "running") {
        guard();
        deadlines.renew(key);
      }
      return result;
    },
    fenceAndDestroy: async (key, resources, stop) => {
      if (vm.nativeExecution) deadlines.fence(key, stop?.cause, stop?.at);
      else deadlines.fence(key);
      return vm.fenceAndDestroy(key, resources, stop);
    },
  };
}

// Adapter for protected, ordered probe events. Only the supervisor can
// publish these. Never parse task output or accept self-reported totals.
export function coverage(commandId) {
  const install = commandId === "install-v1";
  requireValid(install || commandId === "processtree-v1", "COMMAND");
  const expected = install ? Object.keys(commands.install.cases) :
    ["TestCombinedOutputKillsDescendantsHoldingOutput", "TestCombinedOutputSucceedsWhileExitedDescendantsDrain"];
  /** @type {import("./contracts.js").Round[]} */
  const rounds = [];
  const cases = install ? {} : { rounds };
  let failed = false;
  return {
    sample(name, round, passed) {
      if (failed || passed !== true || !expected.includes(name)) { failed = true; return; }
      if (install) {
        if (round !== 1 || cases.end_marker || cases[name]) failed = true;
        cases[name] = 1;
        return;
      }
      if (name === expected[0]) {
        if (round !== rounds.length + 1 || round > 3) failed = true;
        rounds.push({ round, descendants_killed: true, drain_passed: false, drain_iterations: 0 });
        cases[name] = (cases[name] ?? 0) + 1;
      } else {
        const current = rounds.at(-1);
        if (!current || current.round !== round || current.drain_iterations >= 1000) { failed = true; return; }
        if (++current.drain_iterations === 1000) {
          current.drain_passed = true;
          cases[name] = (cases[name] ?? 0) + 1;
        }
      }
    },
    finish: () => failed ? {} : structuredClone(cases),
  };
}

// An unsealed exit may only be completed with its original live clock.
// Reopening a serialized exit cannot recreate that anchor.
const sampleDeadlines = new WeakMap();

// The journal and probe endpoint belong to the protected supervisor. VM
// start waits for ack() only. Poll reads sample() over a separate channel.
export function guestChannel(token, db, probe, now = Date.now) {
  requireValid(hex(token?.task_id) && hex(token.input_digest) && hex(token.lease_digest) &&
    typeof db?.current === "function" && typeof db.save === "function" &&
    typeof probe?.arm === "function", "MONITOR");
  const binding = digest(token);
  const row = db.state;
  const inWindow = (at) => {
    const deadline = sampleDeadlines.get(row.exit);
    return deadline !== undefined && at <= row.sampleUntil && performance.now() <= deadline;
  };
  const linked = (data) => requireValid(data.task_id === token.task_id &&
    data.input_digest === token.input_digest && row.binding === binding && db.current(), "BINDING");
  const events = {
    started(data, pid) {
      linked(data);
      requireValid(!row.pid && id(pid), "START");
      row.pid = pid;
      db.save();
    },
    exited(data, exit, observed = performance.now()) {
      linked(data);
      const obs = observation(exit.observation);
      requireValid(row.pid && !row.exit && obs.execution === "started" &&
        (obs.exit_code === null) !== (obs.signal === null), "EXIT");
      row.exit = structuredClone(exit);
      sampleDeadlines.set(row.exit, observed + sampleLimit);
      row.sampleUntil = Math.min(now() + sampleLimit, time(exit.finished_at) + sampleLimit, time(token.expires_at));
      db.save();
    },
    finished(data, sample) {
      linked(data);
      const { cases, evidence_digest, ...exit } = sample;
      requireValid(row.exit && !row.sample && digest(row.exit) === digest(exit) && hex(evidence_digest), "PROBE");
      const snapshot = { ...row.exit, binding, cases: structuredClone(cases), evidence_digest };
      const collected = now();
      requireValid(inWindow(collected), "PROBE");
      row.sample = { ...snapshot, collected_at: utc(collected) };
      db.save();
    },
  };
  const monitor = {
    async arm(input, inputDigest, uid, tools) {
      requireValid(db.current() && !row.binding && input.task_id === token.task_id &&
        input.command_id === token.command_id && inputDigest === token.input_digest, "BINDING");
      row.binding = binding;
      db.save();
      const tracker = coverage(input.command_id);
      const native = await probe.arm(binding, uid, tools);
      return {
        isolated: native.isolated, read_only: native.read_only, credentials_absent: native.credentials_absent,
        async collectAndStopGroup(pid) {
          linked(token);
          requireValid(row.exit && row.pid === pid && !row.sample && inWindow(now()), "PROBE");
          const proof = await native.stopAndRead(pid);
          requireValid(proof.binding === binding && proof.pid === pid && proof.group_stopped === true &&
            hex(proof.evidence_digest) && Array.isArray(proof.events) && proof.events.length <= 3003, "PROBE");
          for (const event of proof.events) tracker.sample(event.name, event.round, event.passed);
          return { task_id: token.task_id, input_digest: inputDigest, group_stopped: true,
            cases: tracker.finish(), evidence_digest: proof.evidence_digest };
        },
      };
    },
  };
  return {
    events, monitor,
    lastObservation() {
      linked(token);
      if (row.exit) return observation(row.exit.observation);
      return { execution: row.pid ? "started" : "unknown", exit_code: null, signal: null };
    },
    ack() {
      linked(token);
      requireValid(row.pid, "NOT_STARTED");
      return { binding, observation: { execution: "started", exit_code: null, signal: null } };
    },
    sample() {
      linked(token);
      requireValid(row.pid, "NOT_STARTED");
      // A copy made before the cutoff can be stale by the time it arrives.
      // Only the producer can attest that no more samples can be sealed.
      return structuredClone(row.sample ?? (row.exit
        ? { ...row.exit, state: "exited", binding, sample_closed: !inWindow(now()) }
        : { binding, state: "running" }));
    },
  };
}
