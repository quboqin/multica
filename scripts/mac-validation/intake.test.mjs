import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { branch, decide, policy, repoId, utc } from "./policy.mjs";
import { audit } from "./controller.mjs";
import { base, both, fixture, head, merge, next, tree } from "./fixture.mjs";

test("signed ingress rejects bad signatures, repository, installation, event, short SHA and foreign refs", async () => {
  const f = fixture();
  for (const envelope of [
    null, false, 0, "",
    { ...f.envelope(), signature: "sha256=" + "1".repeat(64) },
    { ...f.envelope(), delivery: "" }, { ...f.envelope(), event: "push" },
    f.envelope("push", { repository: { id: repoId, full_name: "other/name" } }),
    f.envelope("push", { installation: { id: 22 } }), f.envelope("push", { before: head.slice(0, 8) }),
    f.envelope("push", { before: "0".repeat(40) }), f.envelope("push", { after: null }),
    f.envelope("push", { ref: "refs/tags/v1.0.0" }), f.envelope("push", { ref: "refs/heads/dev" }),
    f.envelope("workflow_dispatch"), f.envelope("control", { target_sha: head }),
    f.envelope("control", { expires_at: utc(f.now()) }), f.envelope("control", { command: "true" }),
    f.envelope("control", { ref: "refs/heads/../main" }),
  ]) await assert.rejects(f.receive(envelope));
  f.config.policy_digest = "a".repeat(64);
  await assert.rejects(f.submit(), /IDENTITY/);
  f.config.policy_digest = policy;
  f.config.app_id = 15368;
  await assert.rejects(f.submit(), /IDENTITY/);
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.calls.length, 0);
});

test("all PR pages agree with Git, including moved/deleted files and a match on page two", async () => {
  const names = Array.from({ length: 100 }, (_, i) => "docs/" + i);
  const f = fixture([...names, both[1], "removed.go"]);
  f.files.pop();
  f.files[100] = { status: "renamed", previous_filename: both[1], filename: "removed.go" };
  f.pull.changed_files = 101;
  f.files[2].status = "removed";
  const job = await f.submit();
  assert.deepEqual(job.candidate.decisions.map((d) => d.selected), [false, true]);
  assert.ok(f.requests.some(({ path }) => path.endsWith("page=2")));
  f.files.pop();
  await assert.rejects(f.submit(), /PAGE/);
  const large = fixture([...Array.from({ length: 3000 }, (_, i) => "docs/" + i), both[1]]);
  assert.equal((await large.submit()).candidate.decisions[1].selected, true);
  assert.equal(large.requests.some(({ path }) => path.includes("/files?")), false);
});

test("PR source, current head, synchronized base, merge ancestry, tree and total are mandatory", async () => {
  for (const change of [
    (f) => { f.pull.mergeable = null; }, (f) => { f.pull.merge_commit_sha = null; },
    (f) => { f.pull.state = "closed"; }, (f) => { f.pull.head.repo = { id: 987 }; },
    (f) => { f.pull.head.ref = "other"; }, (f) => { f.tip = next; },
    (f) => { f.git.commit = (hash) => ({ tree: hash === merge ? next : tree, parents: [base, head] }); },
    (f) => { f.git.commit = () => ({ tree, parents: [head, base] }); },
    (f) => { f.git.pullRefs = () => { throw new Error("REF"); }; },
    (f) => { f.files[0].filename = "../escape"; }, (f) => { f.files[1] = f.files[0]; },
    (f) => { f.onApi = ({ path }) => { if (path.includes("/files?")) f.pull.head.sha = next; }; },
  ]) {
    const f = fixture();
    const envelope = f.envelope();
    change(f);
    await assert.rejects(f.receive(envelope));
    assert.deepEqual(f.state.jobs, {});
  }
});

test("an unapproved fork or a changed test/selector waits for exact candidate authorization", async () => {
  for (const paths of [both, ["scripts/ci-scope.test.mjs"], ["scripts/install.test.sh"]]) {
    const f = fixture(paths);
    if (paths === both) {
      f.pull.head = { ...f.pull.head, repo: { id: 19 } };
      await assert.rejects(f.submit(), /FORK_ASSOCIATION/);
      f.config.fork_association = true;
    }
    const job = await f.submit();
    assert.equal((await f.step())[0].code, "REVIEW");
    assert.equal(f.runs.length, 0);
    await assert.rejects(f.control("approve", job.key, next));
    await f.control("approve", job.key);
    await f.step();
    assert.equal(f.calls.filter((call) => call === "execute").length, 1);
    assert.ok(f.runs.every((r) => r.head_sha === head));
  }
});

test("delivery and logical candidate dedupe survive redelivery, conflicting content is rejected", async () => {
  const f = fixture();
  const first = f.envelope();
  const key = await f.receive(first);
  assert.equal(await f.receive(first), key);
  assert.equal(await f.receive({ ...first, delivery: randomUUID() }), key);
  await assert.rejects(f.receive(f.envelope("pull_request", { action: "reopened" }, first.delivery)), /REPLAY/);
  await f.step();
  f.pull.state = "closed";
  await f.receive(f.envelope("pull_request", { action: "closed" }));
  await f.step();
  assert.deepEqual(f.calls, ["prepare", "execute", "destroy"]);
  await assert.rejects(audit(f.state.jobs[key], f));
});

test("every push uses its own complete range and gap recovery does not coalesce commits", async () => {
  const f = fixture();
  const ranges = [];
  f.git.diff = (from, to) => { ranges.push([from, to]); return [both[from === base ? 0 : 1]]; };
  f.tip = next;
  const second = f.envelope("push", { before: head, after: next });
  await assert.rejects(f.receive(second), /PUSH_GAP/);
  assert.equal(f.state.cursor, base);
  const first = await f.receive(f.envelope("push"));
  const last = await f.receive(second);
  assert.deepEqual(ranges.slice(-2), [[base, head], [head, next]]);
  assert.notEqual(first, last);
  assert.equal(f.state.cursor, next);
  for (let i = 0; i < 3; i++) await f.step();
  for (const key of [first, last]) assert.equal((await audit(f.state.jobs[key], f)).length, 2);
});

test("schedule is pinned to 03:23 UTC, manual requests resolve a ref and cannot impersonate push", async () => {
  const f = fixture([]);
  const slot = await f.receive();
  assert.equal(await f.receive(), slot);
  const manual = await f.submit("control");
  assert.equal(manual.candidate.ref, branch);
  assert.notEqual(slot, manual.key);
  await assert.rejects(f.control("manual", null, next));
  f.advance(60_000);
  await assert.rejects(f.receive(), /SLOT/);
  await f.step();
  assert.equal(f.calls.filter((name) => name === "execute").length, 1);
  for (let i = 0; i < 4; i++) await f.step();
  assert.deepEqual(f.runs.map((r) => r.name.replace(/-[0-9a-f]{20}$/, "")), ["mac-schedule-install-v1", "mac-schedule-processtree-v1",
    "mac-manual-install-v1", "mac-manual-processtree-v1"]);
  assert.equal(f.calls.filter((name) => name === "execute").length, 4);
});

test("push and PR scope match exact case and include removed paths", () => {
  for (const [files, flags] of [
    [["README.md", "server/go.mod"], [false, false]], [["scripts/install.ps1.test.ps1"], [true, false]],
    [[both[1]], [false, true]], [[".github/workflows/ci.yml"], [true, true]],
    [["Scripts/install.sh", "server/internal/daemon/processtree-x/file.go"], [false, false]],
  ]) for (const event of ["pr", "push"]) {
    assert.deepEqual(decide(event, files).decisions.map((d) => d.selected), flags);
  }
});

test("synchronize accepts GitHub's before/after only when the new SHA equals the verified head", async () => {
  const f = fixture();
  const event = { action: "synchronize", before: next, after: head };
  const key = await f.receive(f.envelope("pull_request", event));
  assert.equal(f.state.jobs[key].candidate.head_sha, head);
  await assert.rejects(f.receive(f.envelope("pull_request", { ...event, after: base })), /SYNC/);
  await f.step();
  f.tip = next;
  assert.equal((await f.step())[0].code, "PUSH_GAP");
  assert.ok(f.runs.every((run) => run.status === "in_progress"));
  await f.receive(f.envelope("push", { after: next }));
  assert.equal(f.state.jobs[key].stale, true);
  await assert.rejects(audit(f.state.jobs[key], f));
});

test("two manual requests on the same commit have independent report names", async () => {
  const f = fixture();
  await f.submit("control");
  await f.submit("control");
  for (let i = 0; i < 5; i++) await f.step();
  assert.equal(new Set(f.runs.map((run) => run.name)).size, 4);
});
