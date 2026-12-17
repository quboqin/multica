import test from "node:test";
import assert from "node:assert/strict";
import { github, listRuns, verifyPush } from "./checks.mjs";
import { head, fixture, next } from "./fixture.mjs";
import { main } from "../mac-validation.mjs";

async function completed(paths) {
  const f = fixture(paths);
  await f.submit("push");
  for (let step = 0; step < 3; step++) await f.step();
  f.github.write = null;
  return f;
}

test("read-only verifier recomputes the exact push range and requires both frozen generations", async () => {
  for (const [paths, results] of [[undefined, ["success", "success"]], [["README.md"], ["skipped", "skipped"]],
    [["scripts/install.ps1"], ["success", "skipped"]]]) {
    const f = await completed(paths);
    const count = f.requests.length;
    assert.deepEqual((await verifyPush(f, head)).map((r) => r.conclusion), results);
    assert.ok(f.requests.slice(count).every((request) => request.method === "GET"));
    assert.deepEqual(f.runs.map((r) => r.name), ["mac-push-install-v1", "mac-push-processtree-v1"]);
    await assert.rejects(verifyPush(f, next));
    f.onSnapshot = (r) => { r.delivery.before = next; };
    await assert.rejects(verifyPush(f, head));
    f.onSnapshot = (r) => { r.job.history.install.push({ plan: { generation: 2 } }); };
    await assert.rejects(verifyPush(f, head));
    f.onSnapshot = undefined;
    f.git.diff = () => ["scripts/install.sh", "scripts/install.ps1"];
    await assert.rejects(verifyPush(f, head));
  }
});

test("missing either push check or replacing it with a different execution can never pass", async () => {
  for (const index of [0, 1]) for (const mutate of [
    (r) => { r.splice(index, 1); },
    (r) => { r[index].name = r[index].name.replace("push", "pr"); },
    (r) => { r[index].name = r[index].name.replace("push", "manual"); },
    (r) => { r[index].name = r[index].name.replace("push", "schedule"); },
    (r) => { r[index].app.id = 15368; },
    (r) => { r[index].head_sha = next; },
    (r) => { r[index].conclusion = "skipped"; },
    (r) => { r[index].status = "queued"; },
    (r) => { r[index].external_id = "other"; },
    (r) => { r[index].output = {}; },
    (r) => { r.push({ ...r[index], id: 303 }); },
    (r) => { r.push({ ...r[index], id: 303, conclusion: "failure" }); },
    (r) => { r.push({ ...r[index], id: 303, status: "in_progress", conclusion: null }); },
  ]) {
    const f = await completed();
    mutate(f.runs);
    await assert.rejects(verifyPush(f, head));
  }
});

test("a green icon without current policy, cleanup or matched evidence is insufficient", async () => {
  for (const change of [
    { schema: 1 }, { schema: 3 }, { event: "pr" }, { after: next }, { repo_id: 1234 }, { executed: false }, { cleaned: false },
    { paths_digest: "x" }, { policy_digest: "x" }, { evidence_digest: null }, { cleanup_digest: null },
    { hits: 0 }, { generation: 7 }, { receipt_digest: null }, { reason: "UNMATCHED" },
  ]) {
    const f = await completed();
    const output = f.runs[0].output;
    output.summary = JSON.stringify({ ...JSON.parse(output.summary), ...change });
    await assert.rejects(verifyPush(f, head));
  }
});

test("list all check pages and fail on missing, duplicate or drifting counts", async () => {
  const f = await completed();
  f.runs.unshift(...Array.from({ length: 100 }, (_, i) => ({ id: i + 500, head_sha: head, name: "unrelated" })));
  assert.equal((await verifyPush(f, head)).length, 2);
  for (const mutate of [
    (value) => value.check_runs.pop(),
    (value) => { value.total_count++; },
    (value) => { value.check_runs[0].id = 500; },
  ]) {
    f.onApi = ({ path, value }) => { if (path.endsWith("page=2")) mutate(value); };
    await assert.rejects(listRuns(f.github, head), /CHECK/);
  }
});

test("missing identity, check credentials and manager configuration are closed by default", async () => {
  await assert.rejects(main(["tick"], {}), /IDENTITY/);
  await assert.rejects(main(["verify-push"], {}), /IDENTITY/);
  assert.throws(() => github(), /NO_READER/);
  const reader = github("reader", null, () => assert.fail());
  assert.equal(reader.write, null);
  await assert.rejects(github("reader", "reader", () => assert.fail()).write("/check-runs", "POST", {}), /NO_REPORTER/);
  await assert.rejects(github("reader", "writer", () => assert.fail()).write("/statuses", "POST", {}), /NO_REPORTER/);
});
