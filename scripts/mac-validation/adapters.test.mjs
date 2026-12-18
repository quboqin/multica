import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { objects, safePath } from "./objects.mjs";
import { invocation, launch, unpack } from "./guest.mjs";
import { exchange, manager } from "./manager.mjs";
import { locked } from "./store.mjs";
import { authenticate, digest, sign } from "./policy.mjs";
import { base, fixture, memoryWitness } from "./fixture.mjs";

function temp(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "mac-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("real Git range covers every commit and move, raw batch expands only as regular files", (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "qqb_main");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "before"), "sample");
  const before = commit();
  git("mv", "sub/before", "after");
  commit();
  writeFileSync(join(dir, "extra"), "read only");
  const after = commit();
  const db = objects(dir);
  assert.deepEqual(db.diff(before, after), ["after", "extra", "sub/before"]);
  assert.throws(() => db.diff(after, before));
  const { tree } = db.commit(after);
  const input = { ...db.source(tree), tree };
  unpack(join(dir, "guest"), input);
  assert.equal(readFileSync(join(dir, "guest", "after"), "utf8"), "sample");
  assert.throws(() => unpack(join(dir, "guest"), input));
  input.batch[0] ^= 1;
  assert.throws(() => unpack(join(dir, "bad"), input), /INPUT/);
  symlinkSync("../unsafe", join(dir, "escape"));
  assert.throws(() => db.manifest(db.commit(commit()).tree), /UNSAFE_ENTRY/);
  for (const path of ["../escape", "sub/../escape", "/abs", ".Git/hooks/setup", "a\\b", "a\0b", "a//b"]) {
    assert.throws(() => safePath(path), /PATH/);
  }
});

test("the guest only accepts a fixed command ID with a clean environment", () => {
  const input = { task_id: digest("task"), command_id: "install-v1" };
  assert.deepEqual(invocation(input).argv, ["bash", "scripts/install.test.sh"]);
  const go = invocation({ ...input, command_id: "processtree-v1" });
  assert.equal(go.cwd, "server");
  assert.deepEqual(go.argv, ["go", "test", "./internal/daemon/processtree/", "-v", "-count=3", "-timeout=5m"]);
  assert.equal(go.env.GOTOOLCHAIN, "local");
  assert.equal(go.env.GOPROXY, "off");
  assert.equal(go.timeout_ms, 360 * 60_000);
  launch(input, (file, args, options) => {
    assert.deepEqual([file, ...args], ["bash", "scripts/install.test.sh"]);
    assert.equal(options.shell, false);
    assert.equal(options.detached, true);
    assert.equal(options.cwd, "/private/job/source");
    assert.equal(options.env.PATH.includes("source"), false);
    assert.equal(options.env.HOME, "/private/job/home");
    assert.equal(options.env.MAC_CHECKS_TOKEN, undefined);
  });
  for (const patch of [{ argv: ["true"] }, { env: {} }, { callback: "invalid" }, { command_id: "install-v2" }]) {
    assert.throws(() => invocation({ ...input, ...patch }));
  }
});

test("controller ledger survives reopen, excludes concurrent writers and refuses reset or key drift", async (t) => {
  const dir = temp(t);
  const f = fixture();
  const witness = memoryWitness();
  await locked(dir, f.config, async (state, save) => {
    state.quarantine = true;
    save();
    await assert.rejects(locked(dir, f.config, () => {}), /EEXIST/);
  }, base, witness);
  await locked(dir, f.config, (state) => assert.equal(state.quarantine, true), undefined, witness);
  await assert.rejects(locked(dir, f.config, () => {}, base, witness));
  await assert.rejects(locked(dir, { ...f.config, app_id: 456 }, () => {}, undefined, witness));
  chmodSync(dir, 0o755);
  await assert.rejects(locked(dir, f.config, () => {}), /PRIVATE/);
});

test("local socket authenticates manager independently of the guest and rejects tampering or replay", async (t) => {
  const key = randomBytes(32);
  const socket = join(temp(t), "m");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  const token = { lease_digest: digest("test") };
  let previous;
  let mode = "valid";
  server.on("connection", (client) => {
    let data = Buffer.alloc(0);
    client.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      const at = data.indexOf(10);
      if (at < 0 || data.length < at + 4) return;
      const { mac, body } = JSON.parse(data.subarray(0, at));
      authenticate(key, "request\n" + body, mac);
      const request = JSON.parse(body);
      assert.equal(request.bytes, 3);
      assert.equal(data.subarray(at + 1).toString(), "abc");
      const response = JSON.stringify({ schema: 1, nonce: request.message.nonce, binding: digest(token) });
      const frame = JSON.stringify({ body: response, mac: sign(mode === "bad" ? randomBytes(32) : key, "response\n" + response) });
      client.end(mode === "replay" ? previous : frame);
      previous ??= frame;
    });
  });
  const call = () => exchange(manager(socket, key), "execute", token, { files: [], batch: Buffer.from("abc") });
  await call();
  mode = "bad";
  await assert.rejects(call(), /SIGNATURE/);
  mode = "replay";
  await assert.rejects(call(), /LEASE/);
  assert.throws(() => manager(socket), /MANAGER/);
});

test("manager validates the signed command, image, lifetime and exact source bytes", async () => {
  const { decodeRequest } = await import("./manager.mjs");
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const token = job.history.install[0].lease;
  const key = randomBytes(32);
  const batch = Buffer.from("test");
  const files = [{ path: "example", size: batch.length }];
  const message = { schema: 1, nonce: digest("nonce"), operation: "execute", ...token,
    input_digest: digest([token.tree, files, digest(batch)]) };
  const decode = (patch = {}, data = batch, now = f.now()) => {
    const body = JSON.stringify({ message: { ...message, ...patch }, files, bytes: batch.length });
    return decodeRequest(JSON.stringify({ body, mac: sign(key, "request\n" + body) }), data, key, f.config.image_digest, now);
  };
  assert.deepEqual(decode().source.batch, batch);
  for (const patch of [{ command_id: "other" }, { argv: ["true"] }, { tree: "short" },
    { image_digest: digest("wrong") }, { generation: 0 }, { schema: 2 }]) assert.throws(() => decode(patch));
  assert.throws(() => decode({}, Buffer.from("fake")), /INPUT/);
  assert.throws(() => decode({}, batch, Date.parse(token.expires_at)), /LEASE/);
});

test("full bare mirror validates the current tip, PR refs and object completeness", (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).trim();
  git("init", "-q", "-b", "qqb_main");
  writeFileSync(join(dir, "safe"), "data");
  git("add", "safe");
  git("commit", "-q", "-m", "test");
  const tip = git("rev-parse", "HEAD");
  const blob = git("rev-parse", "HEAD:safe");
  assert.throws(() => objects(dir).checkMirror(tip), /MIRROR/);
  git("clone", "-q", "--bare", "--no-local", ".", "mirror");
  const mirror = join(dir, "mirror");
  const db = objects(mirror);
  db.checkMirror(tip);
  assert.throws(() => db.checkMirror(base), /MIRROR/);
  assert.throws(() => db.pullRefs(1, tip, tip));
  git("-C", "mirror", "update-ref", "refs/pull/1/head", tip);
  git("-C", "mirror", "update-ref", "refs/pull/1/merge", tip);
  db.pullRefs(1, tip, tip);
  writeFileSync(join(mirror, "shallow"), tip + "\n");
  assert.throws(() => db.checkMirror(tip), /MIRROR/);
  rmSync(join(mirror, "shallow"));
  git("clone", "-q", "--bare", "--no-hardlinks", ".", "loose");
  rmSync(join(dir, "loose", "objects", blob.slice(0, 2), blob.slice(2)));
  assert.throws(() => objects(join(dir, "loose")).checkMirror(tip), /OBJECTS/);
});
