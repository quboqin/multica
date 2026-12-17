// Loaded only by the separately installed bootstrap. Authority, witness,
// driver and transport endpoints come from the pinned environment adapter.
import { github, publish, reconcile, verifyPush } from "./checks.mjs";
import { accept, audit, drain, statistics, tick } from "./controller.mjs";
import { receive, resolve } from "./intake.mjs";
import { journal } from "./journal.mjs";
import { signed } from "./trust.mjs";
import { locked } from "./store.mjs";
import { manager, slotStatus } from "./manager.mjs";
import { openManager, listen } from "./service.mjs";
import { objects, synchronize } from "./objects.mjs";
import { supervise } from "./guest.mjs";
import { branch, configCheck, digest, exact, id, requireValid, sha, time, utc } from "./policy.mjs";

const capabilitiesFor = {
  intake: "directory witness webhook capture read valid",
  mirror: "mirror source valid",
  guest: "input supervisor valid",
  manager: "directory witness driver socket managerKey group authorizePeer valid",
  controller: "directory witness managerKey socket mirror reader delivery highWater reporter authority valid",
  reporter: "directory witness reader writer mirror authority valid",
  verifier: "reader mirror authority valid",
};

export async function run(role, action, args, { config, keys, capabilities: c }) {
  configCheck(config);
  exact(c, capabilitiesFor[role]);
  const guard = (token = undefined) => requireValid(c.valid(token) === true, "REVOKED");
  guard();
  if (role === "intake") {
    requireValid(["init", "accept"].includes(action), "ROLE");
    const db = journal(c.directory, "intake", c.witness, action === "init" ? { headers: [] } : undefined);
    try {
      if (action === "init") return { initialized: true };
      const envelope = await c.read();
      receive(envelope, config, { ...keys, webhook: c.webhook }, Date.now());
      guard();
      // An idempotent channel retains original bytes and signs ordered headers.
      // Crash before local ACK requires redelivery with the same sequence.
      const { record, signature } = await c.capture(envelope, digest(envelope), config.deployment);
      exact(record, "sequence deployment delivery event digest");
      signed(keys.channel, "delivery", record, signature);
      const headers = db.state.headers;
      const prior = headers.find((h) => h.record.delivery === envelope.delivery);
      requireValid(id(record.sequence) && record.event === envelope.event && record.delivery === envelope.delivery &&
        record.digest === digest(envelope) && record.deployment === config.deployment &&
        (prior ? prior.signature === signature : record.sequence === headers.length + 1), "DELIVERY");
      guard();
      if (!prior) {
        headers.push({ record, signature });
        db.save();
      }
      requireValid(db.current(), "ROLLBACK");
      return { accepted: true, sequence: record.sequence };
    } finally { db.close(); }
  }
  if (role === "mirror") {
    requireValid(action === "sync", "ROLE");
    const { tip, pulls } = await c.source();
    return { mirror: synchronize(c.mirror, sha(tip), pulls) };
  }
  if (role === "guest") {
    requireValid(action === "supervise", "ROLE");
    const { input, source } = await c.input();
    guard();
    return supervise(input, source, c.supervisor);
  }
  if (role === "manager") {
    requireValid(["init", "serve"].includes(action) && c.group > 0, "ROLE");
    const engine = await openManager({ ...c, initialize: action === "init", guard });
    if (action === "init") { engine.close(); return { initialized: true }; }
    try {
      const server = await listen({ ...c, key: c.managerKey, image: config.image_digest, engine });
      await new Promise((resolve) => server.once("close", resolve));
      throw new Error("STOPPED");
    } finally { engine.close(); }
  }

  const git = objects(c.mirror);
  const client = github(c.reader, role === "reporter" ? c.writer : undefined);
  const services = { config, keys, github: client, git, now: Date.now, authority: c.authority, guard };
  if (role === "reporter" || role === "verifier") {
    git.checkMirror(await resolve(client, branch));
    guard();
    if (role === "verifier") {
      requireValid(action === "verify-push" && args.length === 1, "ROLE");
      return verifyPush(services, args[0]);
    }
    requireValid(["report", "init"].includes(action), "ROLE");
    const db = journal(c.directory, "reporter", c.witness, action === "init" ? {} : undefined);
    try {
      return action === "init" ? { initialized: true } : await publish(services, args[0], db);
    } finally { db.close(); }
  }
  requireValid(role === "controller" && !client.write, "ROLE");
  if (action === "init") {
    requireValid(sha(args[0]) === await resolve(client, branch) && c.highWater() === 0, "CHECKPOINT");
    git.checkMirror(args[0]);
  }
  return locked(c.directory, config, async (state, save, current) => {
    if (action === "init") return { cursor: state.cursor };
    if (action === "status") return { cursor: state.cursor, quarantine: state.quarantine,
      sequence: state.sequence, attempts: statistics(state) };
    const caughtUp = () => c.highWater() === state.sequence;
    const live = () => {
      guard();
      requireValid(current() && caughtUp() && !state.quarantine, "FROZEN");
    };
    const call = manager(c.socket, c.managerKey);
    const controller = { ...services, manager: call, guard: live, reporter: c.reporter, delivery: c.delivery, caughtUp };

    const entry = Object.values(state.jobs).flatMap((j) => Object.values(j.history).flat())
      .find((item) => item.plan.task_id === state.slot);
    if (state.quarantine) {
      // Only terminal failure readback is permitted after fencing this slot.
      requireValid(action === "tick" && !entry && caughtUp() && current(), "QUARANTINE");
      for (const job of Object.values(state.jobs)) {
        for (const attempt of Object.values(job.history).flat()) {
          if (attempt.result?.reason === "CLEANUP" && attempt.check_run_id && !attempt.report) {
            guard();
            await reconcile(controller, attempt, save);
          }
        }
      }
      return { alerts: [{ code: "QUARANTINE" }] };
    }
    let status;
    try {
      status = await slotStatus(call, config.image_digest);
    } catch (error) {
      if (!entry || action !== "tick") throw error;
      // The recovery probe itself may time out. Keep the revocation clock
      // moving, but never accept a successful poll on an unverified slot.
      const disconnected = async () => { throw error; };
      return { alerts: await tick(state, save, { ...controller, manager: disconnected }, true) };
    }
    requireValid((!status.quarantine || entry) && (!status.active || (entry && status.active === digest(entry.lease))), "RECOVERY");
    if (state.slot && !status.active) {
      // Could be a crash before prepare, after completion, or during destroy.
      // Resolve only by authenticated, idempotent revocation.
      const reason = entry.cancel ? "CANCELLED" : Date.now() >= time(entry.lease.expires_at) ? "TIMEOUT" : "MISSING";
      entry.revoked ??= { reason, at: utc(Date.now()) };
      save();
    }
    if (action === "drain") {
      if (!state.slot) git.checkMirror(await resolve(client, branch));
      return { sequence: await drain(state, save, controller, c.highWater()) };
    }
    if (state.slot) {
      requireValid(action === "tick", "BUSY");
      return { alerts: await tick(state, save, controller, true) };
    }
    live();
    git.checkMirror(await resolve(client, branch));
    if (action === "schedule") return { key: await accept(state, save, controller) };
    if (action === "audit") return audit(state.jobs[args[0]], controller);
    requireValid(action === "tick", "ROLE");
    return { alerts: await tick(state, save, controller) };
  }, action === "init" ? args[0] : undefined, c.witness, keys);
}
