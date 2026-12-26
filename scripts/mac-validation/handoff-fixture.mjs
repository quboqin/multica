import { scenario } from "./succession-fixture.mjs";
import { reopenDelivery } from "./evidence.mjs";
import { writerSession } from "./journal.mjs";
import { control } from "./runtime.mjs";

export async function withHandoff(t, check, { closed = false, deployment, readback = (state) => state } = {}) {
  const s = await scenario(t, deployment);
  const originalWitness = s.c.witness;
  s.hold();
  if (closed) await s.resume();
  s.close();
  const states = new Map();
  for (const action of ["freeze", "activate", "abort"]) {
    s.supervision[action] = (role, owner) => {
      states.set(role, { action, owner });
      return true;
    };
  }
  const options = s.options;
  const owners = options.owners;
  const leases = {};
  for (const [name, owner] of Object.entries(owners)) {
    const open = owner.open;
    owner.open = (...args) => { const lease = open(...args); leases[name] = lease; return lease; };
  }
  const h = reopenDelivery({ ...options, owners, applied: () => readback(options.applied()) });
  const session = writerSession(s.f.config.deployment, () => {});
  const c = { ...s.c, ...h.controller(session.watch("controller", originalWitness)) };
  Object.assign(s.f.sources, { channel: h.signer.channel, approvals: h.signer.approvals });
  s.f.sources.reports.status = h.signer.status;
  s.f.sources.proposal = () => Object.values(s.view().jobs)[0];
  const invoke = () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager);
  const resume = (call = invoke, services = s.f) => h.resume({
    taskId: s.taskId, checkId: s.checkId, services, invoke: call,
  });
  try { await check({ s, h, c, states, invoke, resume, owners, options, leases, controlWitness: originalWitness }); }
  finally { h.close(); session.close(); }
}
