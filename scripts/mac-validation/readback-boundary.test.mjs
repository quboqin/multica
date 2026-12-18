import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { loseReadback } from "./succession-fixture.mjs";
import { reopenDelivery, TransportUnknown } from "./evidence.mjs";

function reader(s, requests, wrong = false) {
  return { ...s.f, github: { get: async (path) => {
    requests.push(path);
    const row = await s.f.github.get(path);
    return wrong && path.startsWith("/check-runs/") ? { ...row, id: row.id + 1 } : row;
  } } };
}

for (const unknown of [true, false]) test(`readback boundary: matching Check then invalid audit history, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const requests = [];
    const transport = new TransportUnknown();
    let issued = 0;
    await assert.rejects(resume(async () => {
      await invoke();
      s.f.onSnapshot = () => { issued++; };
      const proposal = s.f.sources.proposal;
      s.f.sources.proposal = (request) => {
        const job = structuredClone(proposal(request));
        job.history[Object.keys(job.history).find((scope) => scope !== "processtree")][0].conflict = true;
        return job;
      };
      if (unknown) throw transport;
    }, reader(s, requests)), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.cause.message, "REPORT_CONFLICT");
      assert.equal(error.transport, unknown ? transport : undefined);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId, status: "matched" });
      assert.deepEqual(error.audit, { candidateKey: s.key });
      return true;
    });
    assert.equal(requests.filter((path) => path === "/check-runs/" + s.checkId).length, 1);
    assert.equal(issued, 0);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

for (const fault of ["commit", "readback"]) test(`readback boundary: target conflict survives unknown freeze ${fault}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    const requests = [];
    const witness = s.books.gate.witness;
    if (fault === "readback") loseReadback(witness, (state) => state[s.key]?.conflict === true);
    else {
      const commit = witness.commit;
      witness.commit = (...args) => {
        if (JSON.parse(args[3]).state[s.key]?.conflict) throw new Error("SAVE_FAILED");
        return commit(...args);
      };
    }
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, reader(s, requests, true)), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.equal(error.cause, transport);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
      assert.equal(error.freeze.status, "unknown");
      assert.equal(error.freeze.cause.message, fault === "commit" ? "SAVE_FAILED" : "OFFLINE");
      assert.equal(error.rollback.withdrawals.length, 6);
      assert.ok(error.rollback.withdrawals.every((row) => row.status === "confirmed"));
      return true;
    });
    assert.deepEqual(requests, ["/check-runs/" + s.checkId]);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

test("readback boundary: actual wrong Check has confirmed freeze and no audit attribution", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    const requests = [];
    await assert.rejects(resume(undefined, { ...reader(s, requests, true),
      authority: () => assert.fail("wrong Check must stop before audit"),
    }), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
      assert.deepEqual(error.freeze, { status: "confirmed" });
      assert.equal(error.audit, undefined);
      return true;
    });
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

test("readback boundary: a GET error named conflict supplies no target field evidence", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, {
      ...s.f, github: { get: async () => { throw new Error("REPORT_CONFLICT"); } },
    }), (error) => {
      assert.equal(error, transport);
      assert.equal(error.readback, undefined);
      assert.equal(error.freeze, undefined);
      return true;
    });
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

test("readback boundary: plain resume holds its three locks while independent GET waits", async (t) => {
  await withHandoff(t, async ({ s, h, states, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let closing;
    let replacement;
    const nextOwners = s.options.owners;
    const operation = resume(undefined, { ...s.f, github: { get: async (path) => {
      if (path === "/check-runs/" + s.checkId) { entered.resolve(); await release.promise; }
      return s.f.github.get(path);
    } } });
    // Attach rejection handling before allowing the blocked operation to finish.
    const settled = operation.then((value) => ({ value }), (error) => ({ error }));
    await entered.promise;
    try {
      try { h.close(); } catch (error) { closing = error; }
      for (const name of ["gate", "approvals", "channel"]) {
        let lease;
        try { lease = nextOwners[name].open({ approvals: { lookup() {}, record() {} } }, s.f.config.deployment); }
        catch (error) { assert.match(error.message, /EEXIST/); }
        if (lease) { lease.close(); replacement = name; }
      }
    } finally { release.resolve(); }
    const result = await settled;
    assert.match(closing?.message ?? "CLOSED", /IN_FLIGHT/);
    assert.equal(replacement, undefined);
    assert.equal(result.error?.message, "RETIRED");
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    assert.equal(new Set([...states.values()].map((row) => row.owner)).size, 1);
    h.close();
    const next = reopenDelivery(s.options);
    try { assert.equal(next.signer.channel.highWater(), 2); }
    finally { next.close(); }
    s.unchanged();
  });
});

for (const mode of ["unknown", "known", "missing", "matched", "witness"]) test(`readback boundary: registered controller conflict, independent verification ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, states, leases, invoke, resume }) => {
    const transport = new TransportUnknown();
    const requests = [];
    let controlError;
    s.f.onApi = ({ method, path, value }) => {
      if (method === "GET" && path === "/check-runs/" + s.checkId) value.id++;
    };
    s.supervision.abort = (role, owner) => {
      if (role === "reporter") return false;
      states.set(role, { action: "abort", owner });
      return true;
    };
    const services = reader(s, requests);
    if (mode === "missing") services.github.get = async (path) => {
      requests.push(path);
      throw new Error("NO_READER");
    };
    await assert.rejects(resume(async () => {
      await assert.rejects(invoke(), (error) => { controlError = error; return error.message === "REPORT_CONFLICT"; });
      if (mode === "known") throw controlError;
      if (mode === "matched") s.f.onApi = undefined;
      if (mode === "witness") leases.gate.version = () => { throw new Error("NO_WITNESS"); };
      throw transport;
    }, services), (error) => {
      assert.equal(error.cause, mode === "known" ? controlError : transport);
      if (["unknown", "known"].includes(mode)) {
        assert.equal(error.message, "REPORT_CONFLICT");
        assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
        assert.equal(error.freeze.status, "confirmed");
      } else {
        assert.equal(error.message, "CONFLICT_UNVERIFIED");
        assert.equal(error.readback, undefined);
        assert.equal(error.freeze, undefined);
        assert.deepEqual(error.registration, { source: "controller", taskId: s.taskId, checkId: s.checkId });
        assert.equal(error.verification.status, mode === "matched" ? "matched" : "unknown");
      }
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      assert.equal(error.rollback.withdrawals.length, 6);
      return true;
    });
    assert.equal(s.view().jobs[s.key].conflict, s.taskId);
    assert.deepEqual(requests, mode === "witness" ? [] : ["/check-runs/" + s.checkId]);
    assert.equal(s.books.gate.read()[s.key]?.conflict, ["unknown", "known"].includes(mode) ? true : undefined);
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { closed: true });
});
