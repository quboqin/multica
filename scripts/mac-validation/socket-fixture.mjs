import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { witnessStore } from "./evidence.mjs";
import { join } from "node:path";
import { directory, entrypoint, fixture, memoryWitness } from "./fixture.mjs";
import { digest, commands, utc } from "./policy.mjs";
import { openManager, listen } from "./service.mjs";
import { exchange, manager } from "./manager.mjs";

export function simulatedDriver(f) {
  const stops = new Map();
  const stop = (binding, cause = "WITHDRAWN") => {
    if (!stops.has(binding)) stops.set(binding, { binding, cause, at: f.now() });
  };
  const driver = {
    starts: 0, destroys: 0, stops: 0, available: async () => true, inventory: async () => [],
    auditInventory: async () => [], revoked: f.sources.approvals.check, emergencyStop: (...args) => { driver.stops++; stop(...args); },
    fault: (key) => stops.get(key), arm: async () => true, disarm: async () => true,
    clone: async (binding) => ({ binding, isolation: f.isolation, resources: {
      guest: digest([binding, 1]), layer: digest([binding, 2]), media: digest([binding, 3]),
    } }),
    async start(binding) {
      driver.starts++;
      return { binding, observation: { execution: "started", exit_code: null, signal: null } };
    },
    async observe(binding) {
      return { binding, state: "finished", started_at: utc(f.now()), finished_at: utc(f.now()), collected_at: utc(f.now()),
        observation: { execution: "started", exit_code: 7, signal: null }, timed_out: false,
        cases: commands.install.cases, evidence_digest: digest(binding) };
    },
    async fenceAndDestroy(binding, removed) {
      stop(binding);
      driver.destroys++;
      return { binding, removed, fenced: true, group_stopped: true, powered_off: true,
        unregistered: true, layer_removed: true, media_removed: true };
    },
  };
  return driver;
}

// No candidate command is executed. Only the Unix transport, journals,
// clocks and verification logic run against real local resources.
export async function socketScenario(t, both = false, childManager = false, realtime = true, setup = undefined) {
  const f = fixture(both ? undefined : ["scripts/install.sh"], realtime);
  const s = {};
  t.after(close);
  const root = directory(t);
  let socket = join(root, "s");
  const key = randomBytes(32);
  const batch = Buffer.from("abc");
  const files = [{ mode: "100644", size: 3, path: "sample", hash: "a".repeat(40) }];
  f.git.source = (tree) => ({ tree, files, batch, input_digest: digest([tree, files, digest(batch)]) });
  const client = (...args) => manager(socket, key)(...args);
  const driver = simulatedDriver(f);
  setup?.(driver, f);
  f.sources.fault = (key) => driver.fault(key);
  const opts = { directory: root, witness: memoryWitness(), driver, guard: f.guard, now: f.now };
  async function open(initialize) {
    s.engine = await openManager({ ...opts, initialize });
    s.server = await listen({ socket, key, image: f.config.image_digest, engine: s.engine, now: f.now });
  }
  async function close() {
    if (s.server?.listening) await new Promise((resolve) => s.server.close(resolve));
    s.engine?.close();
    s.engine = null;
  }
  if (childManager) {
    const records = directory(t);
    opts.witness = witnessStore(records, f.config.deployment, "manager");
    const child = fork(new URL("./manager-crash-fixture.mjs", import.meta.url), [root, records, socket],
      { stdio: ["ignore", "ignore", "ignore", "ipc"], timeout: 10000 });
    s.child = child;
    s.exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      await s.exited;
    });
    const ready = once(child, "message");
    child.send(key.toString("hex"));
    const [status] = await Promise.race([ready, s.exited]);
    assert.equal(status, "ready");
    s.recover = async () => {
      const [code, signal] = await s.exited;
      assert.equal(code, null);
      assert.equal(signal, "SIGKILL");
      socket = join(root, "recovery");
      await open(false);
    };
  } else await open(true);
  const ctx = await entrypoint(t, f, client);
  ctx.deliver(f.envelope());
  await ctx.run("drain");
  await ctx.run("tick");
  const entry = () => Object.values(ctx.view().jobs)[0].history.install[0];
  const { lease, check_run_id: id } = entry();
  assert.ok(id && lease && driver.starts === (childManager ? 0 : 1));
  return Object.assign(s, ctx, { driver, opts, lease, id, client, entry, reopen: async () => { await close(); await open(false); },
    async proof() {
      const reply = await exchange(client, "read", lease);
      f.sources.measures.set(lease.task_id, structuredClone({ token: lease, reply }));
      return reply;
    },
  });
}
