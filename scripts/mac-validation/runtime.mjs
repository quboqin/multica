// Loaded only by the separately installed bootstrap. Authority, witness,
// driver and transport endpoints come from the pinned environment adapter.
import { github, publish, reconcile, verifyPush } from "./checks.mjs";
import { audit, captureSlot, completeFailure, consumeSlots, drain, statistics, tick } from "./controller.mjs";
import { receive, resolve } from "./intake.mjs";
import { resumeControl } from "./evidence.mjs";
import { journal, withJournal } from "./journal.mjs";
import { signed } from "./trust.mjs";
import { locked } from "./store.mjs";
import { manager, slotStatus } from "./manager.mjs";
import { openManager, listen } from "./service.mjs";
import { objects, synchronize } from "./objects.mjs";
import { supervise } from "./guest.mjs";
import { branch, configCheck, digest, exact, hex, id, requireValid, sha } from "./policy.mjs";
import { publishReceipt, runReleaseSession } from "./release-bridge.mjs";
import { publishAdoption, publishWithdrawal } from "./adoption.mjs";

const capabilitiesFor = {
  intake: "directory witness webhook capture header read valid",
  mirror: "mirror source valid",
  guest: "input supervisor valid",
  manager: "directory witness driver socket managerKey group authorizePeer valid",
  controller: "directory witness managerKey socket mirror reader delivery highWater settle reporter gate authority valid",
  reporter: "directory witness reader writer mirror gate authority valid",
  verifier: "reader mirror authority valid",
};

export async function run(role, action, args, { config, keys, capabilities: c }) {
  configCheck(config);
  exact(c, capabilitiesFor[role]);
  if (["intake", "controller", "reporter", "manager"].includes(role)) {
    requireValid(c.witness?.role === role && c.witness.deployment === config.deployment &&
      typeof c.witness.ordinary === "function" && typeof c.witness.failed === "function", "SESSION");
  }
  const valid = c.witness?.ordinary ? c.witness.ordinary(c.valid) : c.valid;
  const guard = (token = undefined) => requireValid(valid(token) === true, "REVOKED");
  guard();
  if (role === "intake") {
    requireValid(["init", "accept"].includes(action), "ROLE");
    const db = journal(c.directory, "intake", c.witness, action === "init" ? { headers: [], rejected: {} } : undefined);
    return withJournal(db, async () => {
      if (action === "init") return { initialized: true };
      const envelope = await c.read();
      const fingerprint = digest(envelope);
      let replayOnly = false;
      try { receive(envelope, config, { ...keys, webhook: c.webhook }, Date.now()); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "EXPIRED") throw error;
        replayOnly = true;
      }
      guard();
      const captured = await c.capture(envelope, fingerprint, config.deployment, replayOnly);
      if (replayOnly && !captured) {
        db.state.rejected[fingerprint] ??= { reason: "EXPIRED", at: new Date().toISOString() };
        db.save();
        return { accepted: false, alerts: [{ code: "EXPIRED", fingerprint }] };
      }
      guard();
      // An idempotent channel retains original bytes and signs ordered headers.
      // Crash before local ACK requires redelivery with the same sequence.
      const { record, signature } = captured;
      exact(record, "sequence deployment delivery event digest captured_at semantics");
      signed(keys.channel, "delivery", record, signature);
      const headers = db.state.headers;
      requireValid(id(record.sequence) && record.event === envelope.event && record.delivery === envelope.delivery &&
        record.digest === digest(envelope) && record.deployment === config.deployment, "DELIVERY");
      // An earlier capture could have committed before this process crashed.
      // Restore signed headers, never re-issue the original approvals.
      for (let i = 0; i < 8 && headers.length + 1 < record.sequence; i++) {
        const n = headers.length + 1;
        const prior = await c.header(n, AbortSignal.timeout(5000));
        exact(prior.record, "sequence deployment delivery event digest captured_at semantics");
        signed(keys.channel, "delivery", prior.record, prior.signature);
        requireValid(prior.record.sequence === n && prior.record.deployment === config.deployment &&
          hex(prior.record.digest) && !headers.some((h) => h.record.delivery === prior.record.delivery), "DELIVERY");
        guard();
        headers.push({ record: prior.record, signature: prior.signature });
        db.save();
      }
      const prior = headers.find((h) => h.record.delivery === envelope.delivery);
      requireValid(prior ? prior.signature === signature : record.sequence === headers.length + 1, "DELIVERY");
      guard();
      if (!prior) {
        headers.push({ record, signature });
        db.save();
      }
      requireValid(db.current(), "ROLLBACK");
      return { accepted: true, sequence: record.sequence };
    });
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
    } finally { try { await engine.stop(); } finally { engine.close(); } }
  }

  const git = objects(c.mirror);
  const client = github(c.reader, role === "reporter" ? c.writer : undefined);
  // A connection token is not revocable by dropping a cached endpoint.
  // Bind the actual write in the same session as the reporter journal.
  if (client.write && c.witness?.ordinary) client.write = c.witness.ordinary(client.write);
  const services = { config, keys, github: client, git, now: Date.now, authority: c.authority, gate: c.gate, guard };
  if (role === "reporter" || role === "verifier") {
    git.checkMirror(await resolve(client, branch));
    guard();
    if (role === "verifier") {
      if (["adoption-seal", "adoption-publish", "adoption-verify", "adoption-ci", "adoption-merge-ready"].includes(action)) {
        requireValid(action === "adoption-seal" ? args.length === 0 : args.length === (action === "adoption-ci" ? 3 : 2), "ROLE");
        return c.authority({ operation: "adoption", method: action.slice(9),
          args: args.length ? { subject: args[0], event: args[1], ...(action === "adoption-ci" ? { run_id: Number(args[2]) } : {}) } : {} });
      }
      if(["release-session","release-retry"].includes(action))return runReleaseSession(services,args);
      requireValid(action === "verify-push" && args.length === 1, "ROLE");
      return verifyPush(services, args[0]);
    }
    if(action==="release-receipt"){
      requireValid(args.length===1 && hex(args[0]),"RELEASE_RECEIPT");
      return publishReceipt(services,c.authority,args[0]);
    }
    if (action === "adoption-receipt") {
      requireValid(args.length === 1 && hex(args[0]), "ROLE");
      return publishAdoption({ ...services, lookup: async row => {
        const rows = (await import("./checks.mjs")).listRuns;
        const found = (await rows(client, row.proof.subject_sha)).filter(r => r.external_id === row.proof.target_digest);
        requireValid(found.length <= 1, "ADOPTION_DUPLICATE"); return found[0] ?? null;
      } }, (method, args) => c.authority({ operation: "adoption", method, args }), args[0]);
    }
    if (action === "adoption-withdraw") {
      requireValid(args.length === 1 && hex(args[0]), "ROLE");
      return publishWithdrawal({ ...services, runs: hash => import("./checks.mjs").then(m => m.listRuns(client, hash)) },
        (method, args) => c.authority({ operation: "adoption", method, args }), args[0]);
    }
    requireValid(["report", "init"].includes(action), "ROLE");
    const db = journal(c.directory, "reporter", c.witness, action === "init" ? {} : undefined);
    return withJournal(db, async () => {
      return action === "init" ? { initialized: true } : await publish(services, args[0], db);
    });
  }
  requireValid(role === "controller" && !client.write, "ROLE");
  const live = c.witness.ordinary ? c.witness.ordinary(guard) : guard;
  return control(action, args, c, services, manager(c.socket, c.managerKey, live));
}

export async function control(action, args, c, services, call) {
  if (action === "resume") {
    requireValid(args.length === 2, "ROLE");
    return resumeControl({ ...c, services, taskId: args[0], checkId: Number(args[1]), ports: c });
  }
  const { config, keys, guard, git, github: client } = services;
  if (c.witness?.ordinary) {
    const raw = call;
    const ordinary = c.witness.ordinary(raw);
    call = (message, source) => ["destroy", "read"].includes(message.operation)
      ? raw(message, source) : ordinary(message, source);
  }
  const clock = (init = false) => journal(c.directory, "clock", c.witness, init ? {} : undefined);
  if (config.adoption && ["schedule", "tick", "drain", "audit"].includes(action))
    await c.authority({ operation: "adoption", method: "expire", args: {} });
  if (action === "schedule") {
    const db = clock();
    return withJournal(db, () => captureSlot(db, services));
  }
  if (action === "init") {
    requireValid(sha(args[0]) === await resolve(client, branch) && c.highWater() === 0, "CHECKPOINT");
    git.checkMirror(args[0]);
    clock(true).close();
  }
  return locked(c.directory, config, async (state, save, current) => {
    if (action === "init") return { cursor: state.cursor };
    if (action === "status") return { cursor: state.cursor, quarantine: state.quarantine,
      received: state.received, sequence: state.sequence,
      rejected: Object.values(state.deliveries).filter((d) => d.rejection).map((d) =>
        ({ sequence: d.sequence, header: d.header, reason: d.rejection })), attempts: statistics(state) };
    const caughtUp = () => !Object.keys(state.outcomes).length && c.highWater() === state.sequence && Object.keys(state.inbox).length === 0;
    const live = () => {
      guard();
      requireValid(current() && caughtUp() && !state.quarantine, "FROZEN");
    };

    const controller = { ...services, sequence: () => state.sequence, manager: call, guard: live,
      reporter: c.reporter, delivery: c.delivery, settle: c.settle, caughtUp };

    const entry = Object.values(state.jobs).flatMap((j) => Object.values(j.history).flat())
      .find((item) => item.plan.task_id === state.slot);
    if (action === "drain") {
      if (!state.slot) git.checkMirror(await resolve(client, branch));
      const sequence = await drain(state, save, controller, c.highWater());
      return { received: state.received, sequence, alerts: [
        ...(!caughtUp() ? [{ code: "DELIVERY_GAP" }] : []),
        ...(state.quarantine ? [{ code: "QUARANTINE" }] : []),
      ] };
    }
    if (state.quarantine) {
      // Only terminal failure readback is permitted after fencing this slot.
      requireValid(action === "tick" && !entry && current(), "QUARANTINE");
      const alerts = [{ code: "QUARANTINE" }];
      for (const job of Object.values(state.jobs)) {
        if (job.conflict) { alerts.push({ code: "REPORT_CONFLICT" }); continue; }
        for (const attempt of Object.values(job.history).flat()) {
          if ((attempt.result?.reason === "CLEANUP" || attempt.failureProof === "verified") && attempt.check_run_id &&
            (!attempt.report || controller.gate.status(job.key)?.task === attempt.plan.task_id)) {
            guard();
            try {
              if (attempt.failureProof === "pending") await completeFailure(attempt, controller, save);
              // Drain and settle before opening a write gate. A pending
              // cancellation already stopped this lease at the manager.
              requireValid(caughtUp() && current() && (attempt.result.first_reason !== "CANCELLED" ||
                attempt.cancellation), "CONTROL_PENDING");
              await reconcile(controller, attempt, save);
            } catch {
              if (attempt.conflict) { job.conflict = attempt.plan.task_id; save(); }
              alerts.push({ code: attempt.conflict ? "REPORT_CONFLICT" : "UNREPORTED" });
            }
          }
        }
      }
      return { alerts };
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
    if (state.slot && (!status.active || status.quarantine || status.cleaning)) {
      // Could be a crash before prepare, after completion, or during destroy.
      // Resolve only by authenticated, idempotent revocation.
      entry.recover = true;
    }
    if (state.slot) {
      requireValid(action === "tick", "BUSY");
      return { alerts: await tick(state, save, controller, true) };
    }
    live();
    git.checkMirror(await resolve(client, branch));
    if (action === "tick") {
      const db = clock();
      const slots = db.state;
      db.close();
      await consumeSlots(state, save, controller, slots);
    }
    if (action === "audit") return audit(state.jobs[args[0]], controller);
    requireValid(action === "tick", "ROLE");
    return { alerts: await tick(state, save, controller) };
  }, action === "init" ? args[0] : undefined, c.witness, keys);
}
