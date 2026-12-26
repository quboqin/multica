import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { authenticate, commands, digest, exact, hex, limits, requireValid, sign, time, utc } from "./policy.mjs";
import { checkFence, decodeRequest, isolation, observation, inventoryDigest, sampleLimit, terminalResult } from "./manager.mjs";
import { journal } from "./journal.mjs";
import { nativeResources, nativeRun } from "./native.mjs";

export const emptySlot = () => ({ schema: 3, active: null, tasks: {}, declined: {}, nonces: {}, quarantine: false });

function bounded(operation, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("DEADLINE")), ms);
  });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

// The hardware adapter must fence all late calls by binding, even across
// restart. Only opaque inventory digests are allowed outside this boundary.
function inventory(items) {
  if (items?.kind === "native-v1") return nativeResources(items);
  exact(items, "guest layer media");
  requireValid(Object.values(items).every(hex) && new Set(Object.values(items)).size === 3, "INVENTORY");
  return items;
}

function receipt(row, observed) {
  const { token, proof } = row;
  if (proof.kind === "native-v1") {
    nativeRun(token, proof, observed.run, time(observed.collected_at));
    requireValid(observed.run.started_at === observed.started_at && observed.run.finished_at === observed.finished_at &&
      isDeepStrictEqual(observed.observation, { execution: "started", exit_code: observed.run.exit_code, signal: observed.run.signal }), "WAIT");
    return structuredClone(observed.run);
  }
  const cmd = commands[token.command_id === "install-v1" ? "install" : "processtree"];
  const { started_at, finished_at, timed_out, cases, evidence_digest } = observed;
  const { exit_code, signal } = observation(observed.observation);
  requireValid(observed.observation.execution === "started" && observed.binding === row.binding &&
    typeof timed_out === "boolean" && hex(evidence_digest), "WAIT");
  const complete = isDeepStrictEqual(cases, cmd.cases);
  // Do not copy untrusted, potentially unbounded fields into the journal.
  return {
    schema: 1, task_id: token.task_id, generation: token.generation, input_digest: token.input_digest,
    image_digest: token.image_digest, tested_sha: token.tested_sha, lease_digest: token.lease_digest,
    os: proof.os, os_version: proof.os_version, arch: proof.arch, go_version: proof.go_version,
    bash_version: proof.bash_version, cwd: cmd.cwd, argv: cmd.argv, started_at, finished_at,
    collected_at: observed.collected_at, duration_ms: time(finished_at) - time(started_at), exit_code, signal, timed_out,
    cases: complete ? cmd.cases : {}, evidence_digest,
    reason: complete && exit_code === 0 && signal === null && !timed_out ? "PASS" : "TEST",
  };
}

export async function openManager({ directory, witness, driver, now = Date.now, initialize = false, guard }) {
  const db = journal(directory, "manager", witness, initialize ? emptySlot() : undefined);
  const { state } = db;
  function save() {
    try { db.save(); }
    catch (error) {
      state.quarantine = true;
      const row = active();
      // Independent fencing is armed before allocation and survives manager
      // failure. Expedite it even when the journal cannot record revocation.
      if (row) driver?.emergencyStop(row.binding, "WITNESS");
      throw error;
    }
  }
  const active = () => state.tasks[state.active];
  function terminal(row) {
    return { binding: row.binding, fault: row.fault, inventory: row.inventory,
      started_at: row.started_at, finished_at: row.finished_at,
      state: row.cleanup ? "destroyed" : row.phase === "quarantined" ? "quarantined" : "cleaning",
      first_reason: row.reason, observation: row.observation, receipt: row.receipt, isolation: row.proof,
      cleanup: row.cleanup, revoked_at: row.revoked_at };
  }
  let busy = false;
  let cleaning;
  function quarantine(row) {
    state.quarantine = true;
    row.phase = "quarantined";
    state.active = row.token.task_id;
    delete row.cleanup;
    try { save(); } finally { driver?.emergencyStop(row.binding); }
    throw new Error("QUARANTINE");
  }

  async function dispose(row, reason) {
    if (row.cleanup) return row;
    if (cleaning) return cleaning;
    requireValid(active() === row && !state.quarantine, "SLOT");
    // The first stop can precede the manager tombstone. Neither recovery
    // nor a delayed sweep can grant another destruction window.
    const hard = time(row.token.expires_at);
    const lost = row.heartbeat + limits.heartbeat;
    const deadline = Math.min(hard, lost);
    const issued = time(row.token.issued_at);
    let fault;
    try {
      requireValid(row.binding === digest(row.token) && Number.isSafeInteger(lost) &&
        row.heartbeat >= issued && row.heartbeat <= now(), "BINDING");
      if (row.phase === "revoked") requireValid(Number.isSafeInteger(row.revoked_at) &&
        issued <= row.revoked_at && row.revoked_at <= now(), "TIME");
      fault = driver.fault(row.binding);
      if (fault !== undefined) checkFence(fault, row.binding, issued, now());
    } catch { return quarantine(row); }
    const local = row.revoked_at ?? now();
    const at = Math.min(local, deadline, fault?.at ?? Infinity);
    const earlier = row.revoked_at === undefined || at < row.revoked_at;
    if (earlier && fault && fault.at === at) {
      row.fault = fault.cause;
      reason = fault.cause;
    } else if (earlier && at === deadline) {
      reason = hard <= lost ? "TIMEOUT" : "MISSING";
    }
    if (earlier && (!row.finished_at || row.proof?.kind === "native-v1" && at <= time(row.finished_at) && reason !== "WITHDRAWN")) row.reason = reason;
    row.phase = "revoked";
    row.reason ??= reason;
    row.revoked_at = at;
    save(); // Persist the original deadline before requesting destruction.
    cleaning = (async () => {
      const remaining = row.revoked_at + limits.destroy - now();
      requireValid(remaining > 0, "CLEANUP");
      const result = await bounded((async () => {
        // Fence prevents a late clone or execute from reviving a retired lease.
        const stopped = await driver.fenceAndDestroy(row.binding, row.resources, { binding: row.binding, cause: row.reason, at: row.revoked_at });
        requireValid(stopped.binding === row.binding && row.phase === "revoked", "FENCE");
        // The first fence may have been recorded by fenceAndDestroy.
        // Never acknowledge removal on the strength of the VM's flag alone.
        const sealed = driver.fault(row.binding);
        checkFence(sealed, row.binding, issued, now());
        requireValid(!fault || isDeepStrictEqual(fault, sealed) ||
          row.proof?.kind === "native-v1" && sealed.at < fault.at, "FENCE");
        if (sealed.at < row.revoked_at) {
          row.revoked_at = sealed.at;
          row.fault = sealed.cause;
          if (!row.finished_at || row.proof?.kind === "native-v1" && sealed.at <= time(row.finished_at) && sealed.cause !== "WITHDRAWN") row.reason = sealed.cause;
          save();
        }
        if (row.proof?.kind === "native-v1" && stopped.failure === "SUPERVISOR") {
          // The physical stop retains its original cause/time in sealed and
          // custody. fault reports the independently confirmed worker failure;
          // it must not inherit WITHDRAWN from the earlier natural wait fence.
          row.fault = "SUPERVISOR";
          if (row.reason === "PASS") row.reason = "SUPERVISOR";
          save();
        }
        if (stopped.observation) {
          const last = observation(stopped.observation);
          if (last.execution === "started" && row.observation?.exit_code == null && row.observation?.signal == null) {
            row.observation = last;
            save();
          }
        }
        if (stopped.exit && !row.finished_at) {
          recordExit(row, stopped.exit);
          save();
        }
        const after = await driver.inventory();
        const independent = await driver.auditInventory(row.binding);
        requireValid(isDeepStrictEqual(independent, []), "INVENTORY");
        return { stopped, after, independent, sealed };
      })(), remaining);
      const { stopped, after, independent, sealed } = result;
      requireValid(isDeepStrictEqual(driver.fault(row.binding), sealed), "FENCE");
      const native = row.proof?.kind === "native-v1" || row.resources?.kind === "native-v1";
      requireValid(stopped.binding === row.binding && stopped.fenced === true &&
        (native ? stopped.native?.kind === "native-v1" : stopped.group_stopped === true && stopped.powered_off === true &&
          stopped.unregistered === true && stopped.layer_removed === true && stopped.media_removed === true) &&
        isDeepStrictEqual(after, []) && now() <= row.revoked_at + limits.destroy, "RESIDUE");
      if (row.resources) requireValid(isDeepStrictEqual(stopped.removed, row.resources), "RESOURCES");
      const left = row.revoked_at + limits.destroy - now();
      requireValid(left > 0 && await bounded(driver.disarm(row.binding), left) === true &&
        now() <= row.revoked_at + limits.destroy, "DEADLINE");
      requireValid(isDeepStrictEqual(driver.fault(row.binding), sealed), "FENCE");
      row.inventory = native ? { ...stopped.native, resources: row.resources, removed: stopped.removed,
        driver: after, independent, fenced: stopped.fenced, disarmed: true } :
        { resources: row.resources, removed: stopped.removed, driver: after, independent,
          fenced: stopped.fenced, powered_off: stopped.powered_off, group_stopped: stopped.group_stopped, disarmed: true };
      row.cleanup = native ? { kind: "native-v1", stopped: true, permit_removed: true, writes_removed: true, service_removed: true,
        no_residue: true, inventory_digest: inventoryDigest(row.binding, row.inventory), verified_at: utc(row.inventory.verified_at) } :
        { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
          no_residue: true, inventory_digest: inventoryDigest(row.binding, row.inventory), verified_at: utc(now()) };
      terminalResult({ ...row.token, scope: row.token.command_id.split("-")[0] }, row.token, terminal(row), now());
      row.phase = "closed";
      state.active = null;
      save();
      requireValid(now() <= row.revoked_at + limits.destroy, "DEADLINE");
      return row;
    })().catch(() => quarantine(row)).finally(() => { cleaning = undefined; });
    return cleaning;
  }

  function recordExit(row, sample) {
    const obs = observation(sample.observation);
    requireValid(sample.binding === row.binding && obs.execution === "started" &&
      (obs.exit_code !== null || obs.signal !== null) && typeof sample.timed_out === "boolean" &&
      time(row.token.issued_at) <= time(sample.started_at) &&
      time(sample.started_at) <= time(sample.finished_at) && time(sample.finished_at) <= now(), "WAIT");
    row.observation = obs;
    row.started_at = sample.started_at;
    row.finished_at = sample.finished_at;
    // A stop-induced wait status is evidence of exit, not the cause of
    // revocation. Only an earlier failure can supersede the stop.
    const earlier = row.revoked_at !== undefined && time(sample.finished_at) < row.revoked_at &&
      (sample.timed_out || obs.exit_code !== 0 || obs.signal !== null);
    if (!row.reason || (earlier && ["MISSING", "SUPERVISOR", "WITHDRAWN"].includes(row.reason))) {
      row.reason = sample.timed_out ? "TIMEOUT" : obs.exit_code !== 0 || obs.signal !== null ? "TEST" : "MISSING";
    }
  }
  function withdrawal(token) {
    try {
      const revoked = driver.revoked(token);
      if (revoked === true) return "CANCELLED";
      requireValid(revoked === false);
      guard(token);
      return null;
    } catch { return "AUTHORITY_UNAVAILABLE"; }
  }
  function expired(row) {
    return now() >= time(row.token.expires_at) ? "TIMEOUT" :
      now() - row.heartbeat >= limits.heartbeat ? "MISSING" : null;
  }
  async function checkWatchdog(recover = false) {
    const row = active();
    if (!row || state.quarantine || cleaning) return;
    let cause;
    try { requireValid(db.current(), "WITNESS"); }
    catch { cause = "WITNESS"; }
    if (!cause) cause = withdrawal(row.token);
    if (cause) {
      row.fault = cause;
      if (cause !== "CANCELLED") {
        row.reason ??= cause;
        if (cause === "WITNESS") {
          state.quarantine = true;
          driver.emergencyStop(row.binding, cause);
          throw new Error(cause);
        }
        driver.emergencyStop(row.binding, cause);
      }
      return dispose(row, cause);
    }
    const reason = expired(row);
    if (recover || reason || row.phase === "revoked") await dispose(row, reason ?? "MISSING");
  }
  const safety = witness.safety ?? ((_code, fn) => fn);
  const watchdog = safety("CLEANUP", checkWatchdog);
  try {
    requireValid(state.schema === 3 && state.declined && (!state.active || active()), "RECOVERY");
    // A crash could have happened between starting a process and recording it.
    // Never restart, reattach or infer success.
    try { await watchdog(true); }
    catch (error) {
      if (!state.quarantine || !db.current() || active()?.phase !== "quarantined") throw error;
    }
    for (const [task, row] of Object.entries(state.tasks)) {
      requireValid(row.token.task_id === task && row.binding === digest(row.token) &&
        ((row.phase === "closed" && row.cleanup?.no_residue && hex(row.cleanup.inventory_digest)) ||
          (state.quarantine && row === active() && row.phase === "quarantined")), "RECOVERY");
    }
    if (driver && !state.quarantine) requireValid(isDeepStrictEqual(await bounded(driver.inventory(), 1500), []) &&
      isDeepStrictEqual(await bounded(driver.auditInventory(null), 1500), []), "RESIDUE");
  } catch (error) { db.close(); throw error; }

  async function handle({ token, binding, operation, nonce, source, stop }) {
    try { requireValid(db.current(), "WITNESS"); }
    catch {
      state.quarantine = true;
      if (active()) driver?.emergencyStop(active().binding, "WITNESS");
      throw new Error("WITNESS");
    }
    if (!["destroy", "read"].includes(operation)) guard(token);
    requireValid(!state.nonces[nonce], "REPLAY");
    if (operation === "read") {
      const row = state.tasks[token.task_id];
      requireValid(row?.binding === binding && ["closed", "quarantined", "revoked"].includes(row.phase), "UNKNOWN");
      state.nonces[nonce] = true;
      save();
      return terminal(row);
    }
    if (operation === "status") {
      state.nonces[nonce] = true;
      save();
      return { state: "status", active: active()?.binding ?? null, quarantine: state.quarantine,
        cleaning: active()?.phase === "revoked" };
    }
    requireValid(!busy, "BUSY");
    busy = true;
    try {
      if (state.quarantine) {
        const row = active();
        requireValid(row?.binding === binding && ["poll", "destroy"].includes(operation), "QUARANTINE");
        state.nonces[nonce] = true;
        save();
        return terminal(row);
      }
      if (operation !== "destroy") {
        if (driver && active()?.binding === binding) await watchdog();
        guard(token);
        if (driver) requireValid(driver.revoked(token) === false, "REVOKED");
      }
      const key = token.task_id;
      let row = state.tasks[key];
      requireValid(!row || row.binding === binding, "REPLACED");
      state.nonces[nonce] = true;
      save();
      if (operation === "destroy") {
        const existing = state.tasks[token.task_id];
        if (stop && existing?.proof?.kind === "native-v1") {
          requireValid(stop.binding === binding && stop.at >= time(token.issued_at) && stop.at <= now(), "FENCE");
          existing.revoked_at = Math.min(existing.revoked_at ?? Infinity, stop.at);
          existing.reason ??= stop.cause;
          if (existing.finished_at && stop.at <= time(existing.finished_at)) existing.reason = stop.cause;
        }
        if (!row) {
          // No allocation, including a destroy racing ahead of prepare.
          row = state.tasks[key] = { binding, token, phase: "closed", revoked_at: now(), reason: "PREPARATION",
            inventory: { never_claimed: true },
            observation: { execution: "not_started", exit_code: null, signal: null },
            cleanup: { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
              no_residue: true, inventory_digest: inventoryDigest(binding, { never_claimed: true }), verified_at: utc(now()) } };
          save();
        }
        if (!row.cleanup) await dispose(row, withdrawal(token) ?? expired(row) ?? "WITHDRAWN");
        return terminal(row);
      }
      if (operation === "prepare") {
        requireValid(!row && !state.declined[binding] && !state.active && !cleaning &&
          now() - time(token.issued_at) < limits.heartbeat, "CLAIM");
        const available = driver ? await bounded(driver.available(), 1500) : false;
        requireValid(typeof available === "boolean", "DRIVER");
        if (!available) {
          // A subsequent queue attempt has its own lease. This one is spent.
          state.declined[binding] = true;
          save();
          return { state: "unavailable", allocated: false };
        }
        requireValid(isDeepStrictEqual(await bounded(driver.inventory(), 1500), []) &&
          isDeepStrictEqual(await bounded(driver.auditInventory(null), 1500), []), "RESIDUE");
        requireValid(driver.revoked(token) === false, "REVOKED");
        guard(token);
        requireValid(now() - time(token.issued_at) < limits.heartbeat, "LATE");
        state.active = key;
        row = state.tasks[key] = { token, binding, heartbeat: time(token.issued_at), phase: "preparing",
          observation: { execution: "not_started", exit_code: null, signal: null } };
        save();
        try {
          requireValid(await bounded(driver.arm(binding, token), 1500) === true &&
            row.phase === "preparing" && !driver.revoked(token), "FENCE");
          const prepared = await bounded(driver.clone(binding, token.image_digest), 25_000);
          requireValid(row.phase === "preparing" && !expired(row) && prepared.binding === binding, "REVOKED");
          row.resources = inventory(prepared.resources);
          save();
          isolation(prepared.isolation, token.image_digest, token);
          requireValid(!Object.values(state.tasks).some((other) => other !== row && other.resources &&
            Object.values(other.resources).filter(hex).some((item) => Object.values(row.resources).includes(item))), "REUSE");
          row.proof = prepared.isolation;
          row.phase = "ready";
          save();
          return { state: "ready", isolation: row.proof };
        } catch {
          if (driver.preparation && !row.resources) {
            row.reason = "ISOLATION";
            row.revoked_at ??= now();
            save();
            let prepared;
            try { prepared = await bounded(driver.preparation(binding, token, {binding,cause:row.reason,at:row.revoked_at}),
              Math.max(1,row.revoked_at+limits.destroy-now())); }
            catch { return quarantine(row); }
            if (prepared.never_claimed === true) {
              requireValid(prepared.binding === binding && !row.resources && row.observation.execution === "not_started", "BINDING");
              row.inventory = {never_claimed:true};
              row.cleanup = {stopped:true,unregistered:true,layer_removed:true,media_removed:true,no_residue:true,
                inventory_digest:inventoryDigest(binding,row.inventory),verified_at:utc(now())};
              row.phase="closed";state.active=null;save();
              terminalResult({...token,scope:token.command_id.split("-")[0]},token,terminal(row),now());
              throw new Error("ISOLATION");
            }
            isolation(prepared.isolation,token.image_digest,token);
            row.resources=inventory(prepared.resources);row.proof=prepared.isolation;save();
          }
          await dispose(row, "ISOLATION");
          throw new Error("ISOLATION");
        }
      }
      requireValid(active() === row && row && !expired(row) && !cleaning, "INACTIVE");
      if (operation === "execute") {
        requireValid(row.phase === "ready" && source, "DUPLICATE");
        row.phase = "starting";
        row.observation = observation();
        save();
        const { task_id, command_id } = token;
        guard(token);
        requireValid(!expired(row) && !driver.revoked(token), "LATE");
        const ack = await bounded(driver.start(binding, { task_id, command_id }, source), 25_000);
        requireValid(ack.binding === binding && row.phase === "starting" && !expired(row), "REVOKED");
        row.observation = observation(ack.observation);
        requireValid(row.observation.execution === "started", "NOT_STARTED");
        row.phase = "running";
        row.heartbeat = now();
        save();
        return { state: "running", observation: row.observation };
      }
      requireValid(operation === "poll" && row.phase === "running", "ORDER");
      let sample;
      try {
        sample = await bounded(driver.observe(binding), 25_000);
        requireValid(row.phase === "running" && !expired(row) && sample.binding === binding, "LATE");
      } catch {
        if (row.phase === "running") {
          row.fault = "SUPERVISOR";
          driver.emergencyStop(binding, row.fault);
          await dispose(row, "SUPERVISOR");
        }
        return terminal(row);
      }
      async function stopIfWithdrawn() {
        const stop = withdrawal(token);
        if (!stop) return false;
        row.fault = stop;
        driver.emergencyStop(binding, row.fault);
        await dispose(row, stop);
        return true;
      }
      if (sample.state === "running") {
        if (await stopIfWithdrawn()) return terminal(row);
        row.heartbeat = now();
        save();
        return { state: "running", observation: row.observation };
      }
      try {
        requireValid(["exited", "finished"].includes(sample.state), "OBSERVATION");
        const observedAt = performance.now();
        const observedUtc = now();
        recordExit(row, sample);
        save();
        if (await stopIfWithdrawn()) return terminal(row);
        // A final probe is allowed only the remaining part of the fixed
        // window. Never send another running heartbeat after wait(2).
        if (sample.state === "exited") {
          const until = time(row.finished_at) + sampleLimit;
          const leaseEnd = Math.min(time(token.expires_at), row.heartbeat + limits.heartbeat);
          const monotonicEnd = observedAt + (until - observedUtc);
          // The producer stops at 'until'. Allow at most one extra snapshot
          // read (one poll interval), never new collection or a heartbeat.
          const interval = 25;
          const readEnd = Math.min(leaseEnd, until + interval);
          const monotonicReadEnd = observedAt + (readEnd - observedUtc);
          const remaining = () => Math.min(readEnd - now(), monotonicReadEnd - performance.now());
          for (;;) {
            const left = Math.min(until - now(), monotonicEnd - performance.now());
            const last = left <= 0;
            const budget = remaining();
            requireValid(!sample.sample_closed && budget > 0 && row.phase === "running", "PROBE");
            sample = await bounded(driver.observe(binding, true), Math.ceil(budget));
            requireValid(remaining() >= 0 && row.phase === "running" && sample.binding === binding && !expired(row) &&
              sample.started_at === row.started_at && sample.finished_at === row.finished_at &&
              isDeepStrictEqual(sample.observation, row.observation), "PROBE");
            if (await stopIfWithdrawn()) return terminal(row);
            if (sample.state !== "exited") break;
            requireValid(!last && !sample.sample_closed, "PROBE");
            const sleep = Math.min(interval, until - now(), monotonicEnd - performance.now(), remaining());
            if (sleep > 0) await delay(sleep);
          }
        }
        // A protected sample can already be on disk when the next poll
        // arrives. Bound collection time, not the interval between polls.
        const collected = time(sample.collected_at);
        requireValid(sample.state === "finished" && !expired(row) && collected <= now() &&
          collected >= time(row.finished_at) && collected <= time(row.finished_at) + sampleLimit, "PROBE");
        row.receipt = receipt(row, sample);
        row.reason = row.receipt.timed_out ? "TIMEOUT" : row.receipt.reason;
      } catch {
        if (row.phase === "running") {
          row.fault = "SUPERVISOR";
          driver.emergencyStop(binding, row.fault);
          await dispose(row, row.reason ?? "SUPERVISOR");
        }
        return terminal(row);
      }
      save();
      try {
        await dispose(row, row.receipt.timed_out ? "TIMEOUT" : row.receipt.reason);
      } catch {
        return terminal(row);
      }
      return { ...terminal(row), state: "finished" };
    } finally { busy = false; }
  }
  return { handle, watchdog, stop: async () => { if (cleaning) await cleaning; await watchdog(true); }, close: db.close, state };
}

export async function listen({ socket, key, image, engine, now = Date.now, group, authorizePeer }) {
  const dir = dirname(socket);
  const stat = lstatSync(dir);
  requireValid(socket.startsWith("/") && Buffer.byteLength(socket) <= 103 && realpathSync(dir) === dir &&
    stat.isDirectory() && stat.uid === process.getuid?.() && Buffer.isBuffer(key) && key.length === 32 && hex(image), "SOCKET");
  const shared = group !== undefined;
  requireValid(shared ? (stat.mode & 0o777) === 0o710 && stat.gid === group && typeof authorizePeer === "function"
    : (stat.mode & 0o777) === 0o700, "ACCESS");
  const server = createServer((client) => {
    const timeout = setTimeout(() => client.destroy(), 30_000);
    client.on("error", () => client.destroy());
    client.on("close", () => clearTimeout(timeout));
    try {
      if (shared && (lstatSync(socket).gid !== group || authorizePeer(client) !== true)) return client.destroy();
    } catch { return client.destroy(); }
    const chunks = [];
    let length = 0;
    let line;
    let bytes;
    client.on("data", (chunk) => {
      if (!Buffer.isBuffer(chunk)) return client.destroy();
      try {
        if (line === undefined) {
          const lf = chunk.indexOf(10);
          length += lf < 0 ? chunk.length : lf + 1;
          requireValid(length <= 16 * 1024 ** 2, "HEADER");
          chunks.push(lf < 0 ? chunk : chunk.subarray(0, lf));
          if (lf < 0) return;
          line = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          const { body, mac } = JSON.parse(line);
          authenticate(key, "request\n" + body, mac);
          bytes = JSON.parse(body).bytes;
          requireValid(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 256 * 1024 ** 2, "SIZE");
          chunks.length = 0;
          length = 0;
          chunk = chunk.subarray(lf + 1);
        }
        length += chunk.length;
        requireValid(length <= bytes, "EXTRA");
        chunks.push(chunk);
        if (length < bytes) return;
        client.pause();
        const request = decodeRequest(line, Buffer.concat(chunks), key, image, now());
        engine.handle(request).then((reply) => {
          const body = JSON.stringify({ schema: 1, nonce: request.nonce, binding: request.binding, ...reply });
          const frame = JSON.stringify({ body, mac: sign(key, "response\n" + body) });
          requireValid(Buffer.byteLength(frame) <= 16384, "RESPONSE");
          client.end(frame);
        }).catch(() => client.destroy());
      } catch { client.destroy(); }
    });
  });
  server.maxConnections = 2;
  server.listen(socket);
  await once(server, "listening");
  chmodSync(socket, shared ? 0o660 : 0o600);
  const watchdog = setInterval(() => {
    engine.watchdog().catch(() => server.close());
  }, 1000);
  server.once("close", () => clearInterval(watchdog));
  return server;
}
