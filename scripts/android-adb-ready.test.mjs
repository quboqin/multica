import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { adbListener, requireOwnedAdb } from './android-adb-ready.mjs';

const fakeServer = `
  const server = require('node:net').createServer(socket => {
    let request = '';
    socket.on('data', b => {
      request += b.toString();
      if (request.length < 16) return;
      if (request !== '000chost:version') process.exit(2);
      if (process.argv[1] === 'exit') process.exit(9);
      if (process.argv[1] === 'silent') return;
      socket.write('OKAY');
      setImmediate(() => socket.end(process.argv[1] === 'bad' ? '0004zzzz' : '00040029'));
    });
  });
  server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
`;
async function fixture(t, mode = 'ready') {
  const child = spawn(process.execPath, ['-e', fakeServer, mode], { stdio: ['ignore','pipe','pipe'] });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const port = Number((await once(child.stdout, 'data'))[0]);
  const options = { port };
  if (process.platform !== 'linux') options.inspect = () => 'owned';
  return { child, options, receipt: { checks: [] } };
}

test('owned loopback listener answers a framed query before both stages', async t => {
  const { child, options, receipt } = await fixture(t);
  for (let i = 0; i < 2; i++) await requireOwnedAdb(child, receipt, performance.now() + 5000, options);
  assert.equal(receipt.checks.length, 2);
  for (const check of receipt.checks) {
    assert.equal(check.alive, true);
    assert.equal(check.listener, 'owned');
    assert.equal(check.protocol, 'valid');
    assert.equal(check.afterReply, 'owned');
    assert.equal(check.result, 'ready');
  }
});

test('different listener gets no request and stays alive', async t => {
  const { child, receipt } = await fixture(t);
  let connections = 0;
  const other = createServer(socket => { connections++; socket.destroy(); });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const port = other.address().port;
  const inspect = process.platform === 'linux' ? adbListener : () => 'foreign';
  if (process.platform === 'linux') assert.equal(adbListener(undefined, port), 'occupied');
  await assert.rejects(requireOwnedAdb(child, receipt, performance.now() + 5000, { port, inspect }), /foreign/);
  assert.equal(receipt.checks[0].protocol, 'unattempted');
  assert.equal(connections, 0);
  assert.ok(other.listening);
});

test('unreadable ownership and ownership changes fail closed', async t => {
  const { child, receipt, options } = await fixture(t);
  assert.equal(adbListener(child.pid, options.port, '/missing-adb-proc'), 'unknown');
  const sequence = ['unknown', 'owned', 'foreign'];
  for (const reason of [/unknown/, /foreign/]) {
    await assert.rejects(requireOwnedAdb(child, receipt, performance.now() + 5000,
      { ...options, inspect: () => sequence.shift() }), reason);
  }
  assert.equal(receipt.checks[0].protocol, 'unattempted');
  assert.equal(receipt.checks[1].afterReply, 'foreign');
});

test('an already exited server cannot claim an existing listener', async t => {
  const { child, receipt, options } = await fixture(t);
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  await assert.rejects(requireOwnedAdb(child, receipt, performance.now() + 5000, options), /exited/);
  assert.equal(receipt.checks[0].listener, 'unchecked');
});

test('missing listener uses the original deadline and never probes', async t => {
  const { child, receipt, options } = await fixture(t);
  await assert.rejects(requireOwnedAdb(child, receipt, performance.now() + 80,
    { ...options, inspect: () => 'absent' }), /timeout/);
  assert.equal(receipt.checks[0].protocol, 'unattempted');
});

for (const [mode, reason] of [['bad','protocol'], ['silent','timeout'], ['exit','exit']]) {
  test(`a ${mode} responder cannot pass readiness`, async t => {
    const { child, receipt, options } = await fixture(t, mode);
    await assert.rejects(requireOwnedAdb(child, receipt, performance.now() + (mode === 'silent' ? 500 : 5000), options));
    if (mode === 'exit') {
      if (child.exitCode === null) await once(child, 'exit');
      assert.equal(child.exitCode, 9);
      assert.ok(['exited', 'protocol'].includes(receipt.checks[0].result));
    } else assert.equal(receipt.checks[0].result, reason);
    assert.equal(child.listenerCount('exit'), 0);
  });
}
