import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMilestone, observeBuild, ownedProcesses } from './native-build-progress.mjs';
import { runCommand } from './native-desktop-diagnostic.mjs';

test('build milestones preserve task identity and explicit outcomes without inferring completion', () => {
  assert.equal(buildMilestone('> Task :app:stripReleaseDebugSymbols').outcome, undefined);
  assert.equal(buildMilestone('> Task :app:stripReleaseDebugSymbols UP-TO-DATE').outcome, 'UP-TO-DATE');
  for (const line of ['Compiling RCTScheduler.mm private-token', 'Downloading https://secret.example/token', 'Finished boot secret-device']) {
    const result = buildMilestone(line);
    assert.ok(result);
    assert.equal(result.sha256.length, 64);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.equal(JSON.stringify(result).includes('private-token'), false);
  }
  assert.equal(buildMilestone('credential=secret'), null);
});

test('resource samples select only the owned process tree and never expose command paths', () => {
  const result = ownedProcesses('12 1 0.0 100 /private/node\n14 13 4.2 20 /private/clang\n13 12 2.0 10 /private/java\n99 1 99.0 999 /private/other-agent', 12);
  assert.deepEqual(result.map(x => x.pid), [12, 14, 13]);
  assert.equal(result[1].rssBytes, 20480);
  assert.equal(JSON.stringify(result).includes('/private'), false);
  assert.equal(JSON.stringify(result).includes('other-agent'), false);
});

test('real owned process emits timed output, resources, exit and close independently', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'native-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = [], observation = observeBuild(dir, event => events.push(event));
  let result;
  try {
    result = await runCommand(process.execPath, ['-e', 'console.log("> Task :app:compileRelease"); setTimeout(()=>{console.log("BUILD SUCCESSFUL");process.exit(0)},600)'], {
      cwd: dir, env: process.env, log: join(dir, 'raw.log'),
      onEvent(event) { events.push(event); observation.event(event); }, onOutput: observation.output,
    });
  } finally { await observation.close(); }
  assert.equal(result.code, 0);
  assert.ok(events.some(event => event.category === 'build-success'));
  assert.ok(events.some(event => event.event === 'build-resources' && event.processes.some(row => row.pid === event.rootPID)));
  assert.ok(events.some(event => event.event === 'exit'));
  assert.ok(events.some(event => event.event === 'close'));
  for (const event of events) assert.ok(Number.isFinite(Date.parse(event.at)));
});
