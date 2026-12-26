import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

// Linux hosted runner. Prove ownership using the listener inode and only the
// child's descriptors. Do not enumerate other processes or log their metadata.
export function adbListener(pid, port = 5037, proc = '/proc') {
  try {
    const rows = ['tcp', 'tcp6'].flatMap(name =>
      readFileSync(`${proc}/net/${name}`, 'utf8').trim().split('\n').slice(1)
        .map(line => line.trim().split(/\s+/))
        .filter(row => row[3] === '0A' && parseInt(row[1].split(':')[1], 16) === port));
    if (!rows.length) return 'absent';
    if (rows.length !== 1 || !/^[1-9]\d*$/.test(rows[0][9])) return 'unknown';
    if (!pid) return 'occupied';
    const dir = `${proc}/${pid}/fd`;
    for (const fd of readdirSync(dir)) {
      try {
        if (readlinkSync(`${dir}/${fd}`) === `socket:[${rows[0][9]}]`) {
          return rows[0][1].startsWith('0100007F:') ? 'owned' : 'unknown';
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return 'foreign';
  } catch { return 'unknown'; }
}

// A regular adb client may start another daemon on connection failure.
// Send the framed host:version request directly, with a bounded response.
function versionReply(port, timeoutMs, child) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let reply = '';
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const exited = () => finish('exited');
    function finish(state) {
      clearTimeout(timer);
      child.off('exit', exited);
      socket.destroy();
      resolve(state);
    }
    child.once('exit', exited);
    socket.once('connect', () => socket.write('000chost:version'));
    socket.on('data', chunk => {
      reply += chunk.toString('latin1');
      if (reply.length >= 12 || !'OKAY0004'.startsWith(reply.slice(0, 8))) {
        finish(/^OKAY0004[0-9a-fA-F]{4}$/.test(reply) ? 'valid' : 'invalid');
      }
    });
    socket.once('error', () => finish('error'));
    socket.once('end', () => finish('truncated'));
  });
}

export async function requireOwnedAdb(child, receipt, deadline, { port = 5037, inspect = adbListener } = {}) {
  const check = { at: new Date().toISOString(), elapsedMs: 0, listener: 'unchecked', protocol: 'unattempted' };
  receipt.checks.push(check);
  const start = performance.now();
  const remaining = () => Math.floor(deadline - performance.now());
  const fail = reason => {
    check.result = reason;
    throw new Error(`ADB readiness failed: ${reason}`);
  };
  function checkProcess() {
    check.alive = !!child.pid && child.exitCode === null && child.signalCode === null;
    if (!check.alive) fail('exited');
    if (remaining() <= 0) fail('timeout');
  }
  try {
    for (;;) {
      checkProcess();
      check.listener = inspect(child.pid, port);
      if (check.listener !== 'absent') break;
      await sleep(Math.min(100, remaining()));
    }
    checkProcess();
    if (check.listener !== 'owned') fail(check.listener);
    check.listenMs = Math.round(performance.now() - start);
    check.protocol = await versionReply(port, Math.min(3000, remaining()), child);
    checkProcess();
    if (check.protocol !== 'valid') fail(check.protocol === 'timeout' ? 'timeout' : 'protocol');
    check.afterReply = inspect(child.pid, port);
    checkProcess();
    if (check.afterReply !== 'owned') fail(check.afterReply);
    check.result = 'ready';
  } finally {
    check.elapsedMs = Math.round(performance.now() - start);
  }
}
