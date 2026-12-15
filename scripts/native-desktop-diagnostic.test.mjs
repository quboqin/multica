import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { parse } from 'yaml';
import { prepareDesktopVideo, assertStageSuccess, configurePrivatePostgres, coreSpecs, desktopExperiment, redact, rendererCleanup, runCommand, summarizeTests, verifyAPI, verifyCandidate } from './native-desktop-diagnostic.mjs';
import NativeProgressReporter from './native-progress-reporter.mjs';
import { nativeHostResources } from './native-host-resources.mjs';
const require = createRequire(import.meta.url);
const { platformPlan, allowsChild } = require('../e2e/desktop/isolation.cjs');
const { createProgress, recordMainEvent } = require('../e2e/desktop/progress.cjs');
const { safeRendererEvent, observeRenderers } = require('../e2e/desktop/renderer-progress.cjs');
const { desktopBuildIdentity } = require('../e2e/desktop/build-identity.cjs');
const temp = (t) => { const dir = mkdtempSync(join(tmpdir(), 'native-document-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('build identity changes on actual output bytes or paths, not file creation order', (t) => {
  const a = temp(t), b = temp(t);
  for (const root of [a, b]) mkdirSync(join(root, 'renderer'));
  writeFileSync(join(a, 'main.js'), 'main'); writeFileSync(join(a, 'renderer/index.html'), 'renderer');
  writeFileSync(join(b, 'renderer/index.html'), 'renderer'); writeFileSync(join(b, 'main.js'), 'main');
  const identity = desktopBuildIdentity(a);
  assert.equal(identity.files, 2);
  assert.deepEqual(identity, desktopBuildIdentity(b));
  writeFileSync(join(b, 'main.js'), 'changed');
  assert.notEqual(identity.sha256, desktopBuildIdentity(b).sha256);
  writeFileSync(join(b, 'main.js'), 'main');
  writeFileSync(join(b, 'another.js'), 'main');
  assert.notEqual(identity.sha256, desktopBuildIdentity(b).sha256);
});

test('resource evidence separates free memory, disk availability and unsupported cgroups', (t) => {
  const dir = temp(t), evidence = nativeHostResources(dir);
  assert.ok(evidence.totalBytes > 0);
  assert.ok(evidence.freeBytes >= 0);
  assert.ok(evidence.disk.totalBytes > 0);
  assert.ok(evidence.disk.availableBytes >= 0);
  assert.equal(JSON.stringify(evidence).includes(dir), false);
  assert.deepEqual(nativeHostResources(dir, 'win32').cgroup, { status: 'not-applicable' });
  assert.equal(nativeHostResources(join(dir, 'missing')).disk.status, 'unavailable');
});

test('A/B selection retains the existing first scenario and defaults to the full matrix', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  const job = workflow.jobs['native-desktop-diagnostic'];
  assert.equal(job.env.DESKTOP_E2E_PROBE_MODE, '${{ inputs.desktop_probe }}');
  assert.equal(job.env.DIAGNOSTIC_DESKTOP_SCOPE, '${{ inputs.desktop_scope }}');
  assert.deepEqual(desktopExperiment({}).specs, coreSpecs);
  assert.deepEqual(desktopExperiment({}).args, []);
  assert.deepEqual(inputs.desktop_scope.options, ['core', 'first']);
  for (const mode of inputs.desktop_probe.options) for (const scope of inputs.desktop_scope.options) {
    const plan = desktopExperiment({ DESKTOP_E2E_PROBE_MODE: mode, DIAGNOSTIC_DESKTOP_SCOPE: scope });
    assert.equal(plan.mode, mode);
    assert.equal(plan.scope, scope);
    if (scope === 'first') {
      assert.deepEqual(plan.specs, ['e2e/desktop/columns.spec.ts']);
      const titles = [...readFileSync(plan.specs[0], 'utf8').matchAll(/test\("([^"]+)"/g)].map(m => m[1]);
      assert.deepEqual(titles.filter(title => new RegExp(plan.args[1]).test(title)), [titles[0]]);
    }
  }
  assert.throws(() => desktopExperiment({ DESKTOP_E2E_PROBE_MODE: 'invalid' }));
  assert.throws(() => desktopExperiment({ DIAGNOSTIC_DESKTOP_SCOPE: 'invalid' }));
});

for (const mode of ['page-first', 'no-page-probe']) test(`Playwright collects only original columns for first (${mode})`, (t) => {
  const title = 'edits, reorders and reopens native columns in desktop editor and saved history';
  const resultFile = join(temp(t), 'collection.json');
  const plan = desktopExperiment({ DIAGNOSTIC_DESKTOP_SCOPE: 'first', DESKTOP_E2E_PROBE_MODE: mode });
  execFileSync(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.desktop.config.ts', ...plan.specs, ...plan.args, '--list', '--reporter=json'], {
    env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: resultFile }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collected = summarizeTests(JSON.parse(readFileSync(resultFile, 'utf8')));
  assert.equal(collected.tests.length, 1);
  assert.equal(collected.tests[0].title, title);
});

test('renderer exit evidence survives interrupted teardown and never treats missing records as success', t => {
  const profile = temp(t);
  assert.equal(rendererCleanup(profile).verified, false);
  const file = join(profile, 'renderer-events.jsonl');
  const rows = [0, 110, 110, -7, 'secret', 120].map(rendererPID => JSON.stringify({ rendererPID })).join('\n');
  writeFileSync(file, rows);
  const evidence = rendererCleanup(profile, pid => pid === 110 ? 'pid-absent' : 'pid-present');
  assert.deepEqual(evidence.processes, [{ pid: 110, state: 'pid-absent' }, { pid: 120, state: 'pid-present' }]);
  assert.equal(evidence.verified, false);
  assert.equal(rendererCleanup(profile, () => 'pid-absent').verified, true);
  writeFileSync(file, rows + '\n{"rendererPID"');
  assert.equal(rendererCleanup(profile, () => 'pid-absent').verified, false);
});

test('renderer observations distinguish loading, crashes and destruction without exporting URLs or messages', (t) => {
  const dir = temp(t), app = new EventEmitter(), contents = new EventEmitter();
  let destroyed = false;
  Object.assign(contents, { id: 7, isDestroyed: () => destroyed, getOSProcessId: () => 123, isLoadingMainFrame: () => true,
    getURL: () => 'http://localhost/private?token=secret', mainFrame: { processId: 4, routingId: 2 } });
  app.getAppMetrics = () => [{ pid: 123, cpu: { percentCPUUsage: 5 }, memory: { workingSetSize: 100 } }];
  observeRenderers(app, dir);
  try {
    app.emit('web-contents-created', {}, contents);
    contents.emit('dom-ready');
    contents.emit('did-fail-load', {}, -2, 'secret', 'http://private', true);
    contents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 137 });
    destroyed = true; contents.emit('destroyed');
    const text = readFileSync(join(dir, 'renderer-events.jsonl'), 'utf8');
    const events = text.trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.map(event => event.event), ['created', 'dom-ready', 'load-failed', 'gone', 'destroyed']);
    assert.equal(events[0].rendererPID, 123);
    assert.equal(events[3].reason, 'oom');
    assert.equal(events[4].destroyed, true);
    assert.equal(text.includes('secret'), false); assert.equal(text.includes('private'), false);
    assert.deepEqual(safeRendererEvent('evaluate-completed', { readyState: 'complete', token: 'secret', url: 'private' }), { event: 'evaluate-completed', readyState: 'complete' });
  } finally { app.emit('will-quit'); }
});

test('private PG overrides the distro socket location without changing TCP or authentication', (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'postgresql.conf'), "unix_socket_directories = '/var/run/postgresql'\n");
  writeFileSync(join(dir, 'pg_hba.conf'), 'host all all 127.0.0.1/32 trust\n');
  configurePrivatePostgres(dir);
  assert.equal(readFileSync(join(dir, 'postgresql.conf'), 'utf8').trim().split('\n').at(-1), "unix_socket_directories = ''");
  assert.equal(readFileSync(join(dir, 'pg_hba.conf'), 'utf8'), 'host all all 127.0.0.1/32 trust\n');
});

test('native progress identifies an unfinished launch without exporting step values or errors', () => {
  const events = [], reporter = new NativeProgressReporter({}, (event) => events.push(event));
  const testCase = { location: { file: 'e2e/desktop/documents.spec.ts', line: 1 } };
  const parent = { category: 'fixture', title: 'private fixture secret' };
  const launch = { category: 'pw:api', title: 'electron.launch', parent };
  reporter.onTestBegin(testCase);
  reporter.onStepBegin(testCase, {}, parent);
  reporter.onStepBegin(testCase, {}, launch);
  reporter.onStepEnd(testCase, {}, { ...parent, duration: 180000, error: { message: 'secret' } });
  reporter.onTestEnd(testCase, { status: 'timedOut', duration: 180000 });
  assert.equal(events[2].api, 'electron.launch');
  assert.equal(events[2].parent, events[1].id);
  assert.equal(events.some((event) => event.nativeProgress === 'step-end' && event.id === events[2].id), false);
  assert.equal(JSON.stringify(events).includes('secret'), false);
  assert.equal(events.at(-1).status, 'timedOut');
});

test('fixture diagnostics name the unfinished operation and omit raw product logs', async (t) => {
  const dir = temp(t), events = [];
  writeFileSync(join(dir, 'main.log'), 'Error: selected private text token=secret\n');
  recordMainEvent(dir, 'bootstrap');
  const progress = createProgress(dir, (event) => events.push(event));
  try {
    await progress.phase('binary', async () => 1);
    await assert.rejects(progress.phase('launch', async () => { throw new Error('secret'); }));
    await assert.rejects(progress.phase('private text', async () => 1));
    const snapshot = events.find((event) => event.desktopFixture === 'snapshot');
    assert.equal(snapshot.phase, 'launch');
    assert.equal(snapshot.mainEvents[0].event, 'bootstrap');
    assert.equal(snapshot.mainEvents[0].pid, process.pid);
    assert.equal(snapshot.mainTail[0].category, 'error');
    assert.equal(snapshot.mainTail[0].sha256.length, 64);
    assert.equal(events.filter((event) => event.desktopFixture === 'end').length, 1);
    assert.equal(JSON.stringify(events).includes('secret'), false);
    assert.equal(JSON.stringify(events).includes('selected private text'), false);
  } finally { progress.close(); }
  const reported = [], reporter = new NativeProgressReporter({}, (event) => reported.push(event));
  reporter.onStepBegin({}, {}, { category: 'test.step', title: 'desktop-fixture:session-injection' });
  reporter.onStepBegin({}, {}, { category: 'test.step', title: 'desktop-fixture:private text' });
  assert.equal(reported[0].phase, 'session-injection');
  assert.equal(reported[1].phase, undefined);
});

test('native profile plans require loopback and a Windows executable fixture', () => {
  for (const os of ['linux', 'darwin']) assert.equal(platformPlan(os, '/test/profile', '/test/repo', 'http://127.0.0.1:18124').fake, '/test/profile/resources/bin/multica');
  assert.equal(platformPlan('win32', 'C:\\test\\profile', 'C:\\test\\repo', 'http://localhost:18124', 'C:\\fixture.exe').fake, 'C:\\test\\profile\\resources\\bin\\multica.exe');
  for (const api of ['https://localhost:18124', 'http://example.com', 'http://secret@localhost:18124']) assert.throws(() => platformPlan('linux', '/p', '/r', api));
  assert.throws(() => platformPlan('freebsd', '/p', '/r', 'http://localhost'));
  assert.throws(() => platformPlan('linux', 'relative', '/r', 'http://localhost'));
  assert.throws(() => platformPlan('win32', 'C:\\p', 'C:\\r', 'http://localhost'));
  assert.throws(() => platformPlan('win32', 'C:\\p', 'C:\\r', 'http://localhost', 'C:\\fake.cmd'));
});

test('child guard permits only direct fixture execution, never a shell or real CLI', () => {
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    assert.equal(allowsChild(method, '/test/fake', '/test/fake', {}), true);
    assert.equal(allowsChild(method, '/usr/bin/multica', '/test/fake', {}), false);
    assert.equal(allowsChild(method, '/test/fake', '/test/fake', { shell: true }), false);
    assert.equal(allowsChild(method, '/test/fake', '/test/fake', { shell: '/bin/sh' }), false);
  }
  assert.equal(allowsChild('exec', '/test/fake', '/test/fake'), false);
  assert.equal(allowsChild('execSync', '/test/fake', '/test/fake'), false);
});

test('native CLI fixture answers version and rejects daemon or agent commands', (t) => {
  const dir = temp(t), file = join(dir, process.platform === 'win32' ? 'fixture.exe' : 'fixture');
  execFileSync('go', ['build', '-o', file, resolve('scripts/fixtures/desktop-cli.go')], { env: { ...process.env, CGO_ENABLED: '0' } });
  assert.deepEqual(JSON.parse(execFileSync(file, ['version'], { encoding: 'utf8' })), { version: '0.10.0-test' });
  for (const args of [[], ['daemon', 'start'], ['probe'], ['run'], ['agent', 'exec']]) assert.equal(spawnSync(file, args).status, 1);
  const windows = join(dir, 'windows.exe');
  execFileSync('go', ['build', '-o', windows, resolve('scripts/fixtures/desktop-cli.go')], { env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' } });
  assert.equal(readFileSync(windows).subarray(0, 2).toString(), 'MZ');
});

test('driver preserves failure exit codes and kills a timed-out owned process', async (t) => {
  const dir = temp(t);
  const failed = await runCommand(process.execPath, ['-e', 'process.exit(7)'], { cwd: dir, env: process.env, log: join(dir, 'failure.log') });
  assert.equal(failed.code, 7); assert.equal(failed.timedOut, false);
  const timeout = await runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: dir, env: process.env, log: join(dir, 'timeout.log'), timeoutMs: 150 });
  assert.equal(timeout.timedOut, true); assert.notEqual(timeout.code, 0);
});

test('daemon launcher completion does not wait for inherited output handles', async (t) => {
  const dir = temp(t);
  const launcher = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(()=>{ console.log("descendant-finished"); }, 1200)'],
      { stdio: ['ignore', 1, 2] });
    console.log('launcher-finished'); child.unref();
  `;
  const piped = await runCommand(process.execPath, ['-e', launcher], {
    cwd: dir, env: process.env, log: join(dir, 'pipe.log'), timeoutMs: 700,
  });
  assert.equal(piped.code, 0);
  assert.equal(piped.timedOut, true);
  const direct = await runCommand(process.execPath, ['-e', launcher], {
    cwd: dir, env: process.env, log: join(dir, 'file.log'), timeoutMs: 700, fileOutput: true,
  });
  assert.equal(direct.code, 0);
  assert.equal(direct.timedOut, false);
  assert.match(readFileSync(join(dir, 'file.log'), 'utf8'), /launcher-finished/);
  // Collect the bounded fixture descendant before removing its output directory.
  await new Promise((done) => setTimeout(done, 1400));
  assert.match(readFileSync(join(dir, 'file.log'), 'utf8'), /descendant-finished/);
});

test('provenance refuses shared runners, mismatched commits, local env, and tracked edits', (t) => {
  const dir = temp(t);
  execFileSync('git', ['init', '-q', dir]);
  mkdirSync(join(dir, 'e2e/desktop'), { recursive: true });
  writeFileSync(join(dir, 'e2e/desktop/isolation.cjs'), 'fixture');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'], { cwd: dir });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', DIAGNOSTIC_TARGET_SHA: sha };
  assert.equal(verifyCandidate(dir, env), sha);
  assert.throws(() => verifyCandidate(dir, { ...env, RUNNER_ENVIRONMENT: 'self-hosted' }));
  assert.throws(() => verifyCandidate(dir, { ...env, DIAGNOSTIC_TARGET_SHA: '0'.repeat(40) }));
  writeFileSync(join(dir, '.env.worktree'), 'DATABASE_URL=shared');
  assert.throws(() => verifyCandidate(dir, env));
  rmSync(join(dir, '.env.worktree'));
  writeFileSync(join(dir, 'e2e/desktop/isolation.cjs'), 'changed');
  assert.throws(() => verifyCandidate(dir, env));
});

test('public evidence omits auth from logs and raw Playwright errors and attachments', () => {
  assert.equal(redact('postgres://user:secret@localhost/db eyJabc.def.ghi mat_secret authorization: Bearer secret'), '[database] [jwt] [token] authorization: [redacted]');
  const summary = summarizeTests({ stats: { expected: 1 }, suites: [{ suites: [{ specs: [{ title: 'document', file: 'file.ts', tests: [{ status: 'expected', results: [{ status: 'passed', duration: 2, error: { message: 'secret' }, attachments: [{ path: 'trace.zip' }] }] }] }] }] }] });
  assert.equal(summary.tests.length, 1);
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  assert.equal(JSON.stringify(summary).includes('trace.zip'), false);
});

test('optional workflow keeps source independent from fixed candidate and uses only standard runners', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['push', 'pull_request', 'schedule', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.native_platform.options, ['ubuntu-latest', 'windows-latest', 'macos-latest']);
  const job = workflow.jobs['native-desktop-diagnostic'];
  assert.deepEqual(job.permissions, { contents: 'read' });
  const runner = (value) => Function('inputs', `return (${job['runs-on'].slice(3, -2)});`)({ native_platform: value });
  for (const os of ['windows-latest', 'macos-latest']) assert.equal(runner(os), os);
  for (const os of ['ubuntu-latest', 'self-hosted', 'macos-latest-large', 'custom-paid']) assert.equal(runner(os), 'ubuntu-24.04');
  const validate = job.steps.find(step => step.name === 'Validate full candidate SHA').run;
  assert.ok(validate.includes('[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 && "$RUNNER_ARCH" == X64 ]]'));
  assert.equal(job['continue-on-error'], undefined);
  const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkouts[0].with.ref, '${{ github.workflow_sha }}');
  assert.equal(checkouts[1].with.ref, '${{ inputs.target_sha }}');
  assert.ok(checkouts.every((step) => step.with['persist-credentials'] === false));
  assert.ok(job.steps.every((step) => step['continue-on-error'] === undefined));
  const upload = job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.path, 'native-report/public/');
  assert.ok(coreSpecs.every((file) => !/export-print|translation/.test(file)));
});


test('only the native Ubuntu desktop driver prepares video before running the original scenarios', async () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const job = workflow.jobs['native-desktop-diagnostic'];
  const install = job.steps.findIndex(step => step.run === 'pnpm install --frozen-lockfile' && step['working-directory'] === 'candidate');
  const system = job.steps.findIndex(step => step.run?.includes('pnpm exec playwright install-deps chromium'));
  const execute = job.steps.findIndex(step => step.run?.includes('xvfb-run -a node diagnostic/scripts/native-desktop-diagnostic.mjs'));
  assert.ok(install >= 0 && install < system && system < execute);
  assert.equal(job.env.DIAGNOSTIC_NATIVE_PLATFORM, '${{ inputs.native_platform }}');
  const source = readFileSync('scripts/native-desktop-diagnostic.mjs', 'utf8');
  const prepare = source.indexOf('await prepareDesktopVideo(step, workload, runtimeEnv)');
  assert.ok(prepare > source.indexOf('runtimeEnv = { ...env'));
  assert.ok(prepare < source.indexOf("await step('electron'"));
  const calls = [];
  const step = async (...args) => calls.push(args);
  const env = { DIAGNOSTIC_NATIVE_PLATFORM: 'ubuntu-latest' };
  await prepareDesktopVideo(step, {}, env, 'linux');
  await prepareDesktopVideo(step, undefined, env, 'darwin');
  await prepareDesktopVideo(step, undefined, env, 'win32');
  await prepareDesktopVideo(step, undefined, {}, 'linux');
  assert.deepEqual(calls, []);
  await prepareDesktopVideo(step, undefined, env, 'linux');
  assert.deepEqual(calls, [['playwright-ffmpeg', process.execPath, [resolve('scripts/prepare-desktop-ffmpeg.mjs')]]]);
  await assert.rejects(prepareDesktopVideo(async () => { throw new Error('encoder'); }, undefined, env, 'linux'), /encoder/);
});

test('video preparation uses candidate CLI, probes the registered executable and suppresses private output', t => {
  const cwd = temp(t);
  const modules = join(cwd, 'node_modules');
  const cli = join(modules, '@playwright/test');
  const core = join(modules, 'playwright-core/lib/server/registry');
  mkdirSync(cli, { recursive: true });
  mkdirSync(core, { recursive: true });
  mkdirSync(join(modules, 'playwright'));
  writeFileSync(join(modules, 'playwright/package.json'), '{}');
  writeFileSync(join(core, 'index.js'), `
    if (process.env.FIXTURE === 'spawn') process.execPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
    exports.registry = { findExecutable: name => name === 'ffmpeg' && ({
      revision: process.env.FIXTURE === 'registry' ? 'secret' : '123',
      executablePath: () => process.env.PLAYWRIGHT_BROWSERS_PATH
    }) };
  `);
  writeFileSync(join(cli, 'cli.js'), `
    console.error('private installer log', process.cwd());
    if (process.argv.slice(2).join(' ') !== 'install ffmpeg') process.exit(2);
    console.warn('Warning: unsupported platform, falling back to another build');
    const fixture = process.env.FIXTURE;
    if (fixture === 'signal') process.kill(process.pid, 'SIGTERM');
    else if (fixture === 'http') {
      console.error('Error: Download failed: server returned code 403 body secret URL: https://secret.invalid');
      console.error('Error: EACCES: secret');
      process.exitCode = 9;
    } else if (fixture === 'install') process.exitCode = 1;
    else if (fixture === 'platform') {
      console.log('Error: ERROR: Playwright does not support ffmpeg on secret');
      process.exitCode = 1;
    } else if (fixture === 'cache') {
      process.stderr.write('Error: EACCES: mkdir ' + process.cwd());
      process.exitCode = 1;
    } else if (fixture === 'size') {
      console.error('Error: Download failed: size mismatch, file size: 10, expected size: 99');
      process.exitCode = 1;
    } else if (fixture !== 'missing') require('node:fs').writeFileSync(
      process.env.PLAYWRIGHT_BROWSERS_PATH,
      '#!/bin/sh\\n' + (fixture === 'version' ? 'exit 7' : '[ "$1" = "-version" ]') + '\\n',
      { mode: fixture === 'permission' ? 0o600 : 0o700 });
  `);
  const run = fixture => {
    const proc = spawnSync(process.execPath, [resolve('scripts/prepare-desktop-ffmpeg.mjs')], {
      cwd, encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(cwd, fixture), FIXTURE: fixture },
    });
    assert.equal(proc.stderr, '');
    assert.equal(proc.status, fixture === 'success' ? 0 : 1);
    assert.ok(!proc.stdout.includes(cwd));
    assert.doesNotMatch(proc.stdout, /secret|private|https?:|PLAYWRIGHT|Bearer/i);
    return JSON.parse(proc.stdout);
  };
  const pending = { revision: '123', readable: 'not-run', executable: 'not-run', version: 'not-run' };
  const installed = { launch: 'started', exitCode: 0, signal: null, firstError: null };
  assert.deepEqual(run('registry'), { ...pending, revision: null, failure: 'registry',
    installer: { ...installed, launch: 'not-started', exitCode: null } });
  const failed = { ...pending, failure: 'install' };
  assert.deepEqual(run('spawn'), { ...failed, installer: { ...installed, launch: 'failed', exitCode: null,
    firstError: { category: 'system', code: 'ENOENT' } } });
  for (const [fixture, firstError] of [
    ['install', { category: 'unknown' }], ['http', { category: 'http', status: 403 }],
    ['platform', { category: 'unsupported-platform' }], ['cache', { category: 'system', code: 'EACCES' }],
    ['size', { category: 'integrity' }],
  ]) {
    assert.deepEqual(run(fixture), { ...failed, installer: { ...installed, exitCode: fixture === 'http' ? 9 : 1, firstError } });
  }
  assert.deepEqual(run('missing'), { ...pending, installer: installed, failure: 'readable', readable: 'failed', code: 'ENOENT' });
  if (process.platform !== 'win32') {
    assert.deepEqual(run('signal'), { ...failed, installer: { ...installed, exitCode: null,
      signal: 'SIGTERM', firstError: { category: 'unknown' } } });
    assert.deepEqual(run('permission'), { ...pending, installer: installed, failure: 'executable',
      code: 'EACCES', readable: 'passed', executable: 'failed' });
    const ready = { revision: '123', installer: installed, readable: 'passed', executable: 'passed' };
    assert.deepEqual(run('version'), { ...ready, failure: 'version', version: 'failed' });
    assert.deepEqual(run('success'), { ...ready, version: 'passed' });
  }
});

test('health identity must match both the candidate and the owned process', () => {
  const sha = 'a'.repeat(40);
  verifyAPI({ status: 'ok', commit: sha, pid: 123 }, sha, 123);
  assert.throws(() => verifyAPI({ status: 'ok', commit: sha, pid: 456 }, sha, 123));
  assert.throws(() => verifyAPI({ status: 'ok', commit: 'old', pid: 123 }, sha, 123));
  assert.throws(() => verifyAPI({ status: 'ok' }, sha, 123));
});


test('a readiness process exiting zero after its deadline still fails the stage', async (t) => {
  const dir = temp(t), events = [];
  const result = await runCommand(process.execPath, ['-e',
    "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000)"],
    { cwd: dir, env: process.env, log: join(dir, 'ready.log'), timeoutMs: 500,
      onEvent: (event) => events.push(event) });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, true);
  assert.throws(() => assertStageSuccess('ios-ready', result), /deadline/);
  for (const name of ['start', 'spawn', 'timeout', 'terminate-start', 'terminate-end', 'exit', 'close'])
    assert.ok(events.some((event) => event.event === name), name);
  assert.ok(events.find((event) => event.event === 'spawn').pid > 0);
  assert.ok(events.every((event) => event.at && event.elapsedMs >= 0));
});

test('failed executable creation is recorded before the diagnostic exits', async (t) => {
  const dir = temp(t), events = [];
  const result = await runCommand(join(dir, 'missing'), [], { cwd: dir, env: process.env,
    log: join(dir, 'missing.log'), onEvent: (event) => events.push(event) });
  assert.equal(result.code, 1);
  assert.ok(events.some((event) => event.event === 'error' && event.code === 'ENOENT'));
  assert.throws(() => assertStageSuccess('launch', result));
});
