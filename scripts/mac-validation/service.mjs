import { createServer } from "node:net";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { authenticate, commands, digest, exact, hex, limits, requireValid, sign, time, utc } from "./policy.mjs";
import { decodeRequest, isolation, observation } from "./manager.mjs";
import { journal } from "./journal.mjs";

export const emptySlot = () => ({ schema: 1, active: null, tasks: {}, nonces: {}, quarantine: false });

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
  exact(items, "guest layer media");
  requireValid(Object.values(items).every(hex) && new Set(Object.values(items)).size === 3, "INVENTORY");
  return items;
}

function receipt(row, observed) {
  const { token, proof } = row;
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
    duration_ms: time(finished_at) - time(started_at), exit_code, signal, timed_out,
    cases: complete ? cmd.cases : {}, evidence_digest,
    reason: complete && exit_code === 0 && signal === null && !timed_out ? "PASS" : "TEST",
  };
}

export async function openManager({ directory, witness, driver, now = Date.now, initialize = false, guard }) {
  const db = journal(directory, "manager", witness, initialize ? emptySlot() : undefined);
  const { state, save } = db;
  const active = () => state.tasks[state.active];
  let busy = false;
  let cleaning;
  function quarantine(row) {
    state.quarantine = true;
    row.phase = "quarantined";
    save();
    throw new Error("QUARANTINE");
  }

  async function dispose(row, reason) {
    if (row.cleanup) return row;
    if (cleaning) return cleaning;
    requireValid(active() === row && !state.quarantine, "SLOT");
    row.phase = "revoked";
    row.reason ??= reason;
    row.revoked_at ??= now();
    save(); // The tombstone precedes any contact with the driver.
    cleaning = (async () => {
      const remaining = row.revoked_at + limits.destroy - now();
      requireValid(remaining > 0, "CLEANUP");
      const result = await bounded((async () => {
        // Fence prevents a late clone or execute from reviving a retired lease.
        const stopped = await driver.fenceAndDestroy(row.binding, row.resources);
        const after = await driver.inventory();
        return { stopped, after };
      })(), remaining);
      const { stopped, after } = result;
      requireValid(stopped.binding === row.binding && stopped.fenced === true &&
        stopped.group_stopped === true && stopped.powered_off === true &&
        stopped.unregistered === true && stopped.layer_removed === true && stopped.media_removed === true &&
        isDeepStrictEqual(after, []) && now() <= row.revoked_at + limits.destroy, "RESIDUE");
      if (row.resources) requireValid(isDeepStrictEqual(stopped.removed, row.resources), "RESOURCES");
      if (stopped.observation) {
        const last = observation(stopped.observation);
        if (last.execution === "started" && (!row.receipt || row.observation?.execution !== "started")) row.observation = last;
      }
      row.cleanup = { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
        no_residue: true, inventory_digest: digest([row.binding, row.resources, after]), verified_at: utc(now()) };
      row.phase = "closed";
      state.active = null;
      save();
      return row;
    })().catch(() => quarantine(row)).finally(() => { cleaning = undefined; });
    return cleaning;
  }

  function expired(row) {
    return now() >= time(row.token.expires_at) ? "TIMEOUT" :
      now() - row.heartbeat >= limits.heartbeat ? "MISSING" : null;
  }
  async function watchdog(recover = false) {
    const row = active();
    if (!row || state.quarantine) return;
    try { guard(row.token); } catch { return dispose(row, "REVOKED"); }
    const reason = expired(row);
    if (recover || reason || row.phase === "revoked") await dispose(row, reason ?? "MISSING");
  }
  try {
    requireValid(state.schema === 1 && !state.quarantine && (!state.active || active()), "RECOVERY");
    // A crash could have happened between starting a process and recording it.
    // Never restart, reattach or infer success.
    await watchdog(true);
    for (const [task, row] of Object.entries(state.tasks)) {
      requireValid(row.token.task_id === task && row.binding === digest(row.token) &&
        row.phase === "closed" && row.cleanup?.no_residue && hex(row.cleanup.inventory_digest), "RECOVERY");
    }
    if (driver) requireValid(isDeepStrictEqual(await bounded(driver.inventory(), 1500), []), "RESIDUE");
  } catch (error) { db.close(); throw error; }

  async function handle({ token, binding, operation, nonce, source }) {
    requireValid(!busy && db.current() && !state.nonces[nonce], "REPLAY");
    busy = true;
    try {
      if (operation === "status") {
        state.nonces[nonce] = true;
        save();
        return { state: "status", active: active()?.binding ?? null, quarantine: state.quarantine };
      }
      if (state.quarantine) {
        const row = active();
        requireValid(row?.binding === binding && ["poll", "destroy"].includes(operation), "QUARANTINE");
        state.nonces[nonce] = true;
        save();
        return { state: "quarantined", observation: row.observation, receipt: row.receipt, isolation: row.proof };
      }
      if (operation !== "destroy") guard(token);
      const key = token.task_id;
      let row = state.tasks[key];
      requireValid(!row || row.binding === binding, "REPLACED");
      state.nonces[nonce] = true;
      save();
      if (operation === "destroy") {
        if (!row) {
          // No allocation, including a destroy racing ahead of prepare.
          row = state.tasks[key] = { binding, token, phase: "closed",
            observation: { execution: "not_started", exit_code: null, signal: null },
            cleanup: { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
              no_residue: true, inventory_digest: digest([binding, "never_claimed"]), verified_at: utc(now()) } };
          save();
        }
        await dispose(row, "CANCELLED");
        return { state: "destroyed", cleanup: row.cleanup, observation: row.observation };
      }
      if (operation === "prepare") {
        requireValid(!row && !state.active && !cleaning &&
          now() - time(token.issued_at) < limits.heartbeat, "CLAIM");
        const available = driver ? await bounded(driver.available(), 1500) : false;
        requireValid(typeof available === "boolean", "DRIVER");
        if (!available) {
          return { state: "unavailable", allocated: false };
        }
        requireValid(isDeepStrictEqual(await bounded(driver.inventory(), 1500), []), "RESIDUE");
        guard(token);
        requireValid(now() - time(token.issued_at) < limits.heartbeat, "LATE");
        state.active = key;
        row = state.tasks[key] = { token, binding, heartbeat: time(token.issued_at), phase: "preparing",
          observation: { execution: "not_started", exit_code: null, signal: null } };
        save();
        try {
          const prepared = await bounded(driver.clone(binding, token.image_digest), 25_000);
          requireValid(row.phase === "preparing" && !expired(row) && prepared.binding === binding, "REVOKED");
          row.resources = inventory(prepared.resources);
          save();
          isolation(prepared.isolation, token.image_digest);
          requireValid(!Object.values(state.tasks).some((other) => other !== row && other.resources &&
            Object.values(other.resources).some((item) => Object.values(row.resources).includes(item))), "REUSE");
          row.proof = prepared.isolation;
          row.phase = "ready";
          save();
          return { state: "ready", isolation: row.proof };
        } catch {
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
        requireValid(!expired(row), "LATE");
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
      const sample = await bounded(driver.observe(binding), 25_000);
      requireValid(row.phase === "running" && !expired(row) && sample.binding === binding, "LATE");
      row.heartbeat = now();
      if (sample.state === "running") {
        save();
        return { state: "running", observation: row.observation };
      }
      requireValid(sample.state === "finished", "OBSERVATION");
      row.receipt = receipt(row, sample);
      row.observation = observation(sample.observation);
      save();
      try {
        await dispose(row, row.receipt.timed_out ? "TIMEOUT" : row.receipt.reason);
      } catch {
        return { state: "quarantined", observation: row.observation, receipt: row.receipt, isolation: row.proof };
      }
      return { state: "finished", receipt: row.receipt, isolation: row.proof, cleanup: row.cleanup };
    } finally { busy = false; }
  }
  return { handle, watchdog, close: db.close, state };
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
