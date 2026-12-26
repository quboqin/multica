#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateTarget } from './web-build-diagnostic.mjs';
import { nativeHostResources } from './native-host-resources.mjs';
const { desktopBuildIdentity } = createRequire(import.meta.url)('../e2e/desktop/build-identity.cjs');

export const coreSpecs = [
  'e2e/desktop/documents.spec.ts',
  'e2e/desktop/manual-merge.spec.ts',
  'e2e/desktop/columns.spec.ts',
  'e2e/desktop/readonly-draft.spec.ts',
];
export function desktopExperiment(env) {
  const mode = env.DESKTOP_E2E_PROBE_MODE || 'page-first';
  const scope = env.DIAGNOSTIC_DESKTOP_SCOPE || 'core';
  if (!['page-first', 'no-page-probe'].includes(mode)) throw new Error('Invalid desktop probe mode');
  if (!['core', 'first'].includes(scope)) throw new Error('Invalid desktop diagnostic scope');
  // The original Ubuntu run collected columns first, independent of coreSpecs array order.
  if (scope === 'first') return { mode, scope, specs: ['e2e/desktop/columns.spec.ts'],
    args: ['--grep', 'edits, reorders and reopens native columns in desktop editor and saved history$'] };
  return { mode, scope, specs: coreSpecs, args: [] };
}
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const capture = (file, args, cwd) => execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function processState(pid) {
  try { process.kill(pid, 0); return 'pid-present'; }
  catch (error) { return error.code === 'ESRCH' ? 'pid-absent' : 'unknown'; }
}

// Inspect all recorded renderer processes, including those replaced on navigation.
// This is independent of fixture teardown and still works after a worker timeout.
export function rendererCleanup(profile, inspect = processState) {
  const pids = new Set();
  let incomplete = false;
  try {
    for (const line of readFileSync(join(profile, 'renderer-events.jsonl'), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const { rendererPID } = JSON.parse(line);
        if (Number.isSafeInteger(rendererPID) && rendererPID > 0 && rendererPID <= 2147483647) pids.add(rendererPID);
      } catch { incomplete = true; }
    }
  } catch { incomplete = true; }
  const processes = [...pids].map((pid) => ({ pid, state: inspect(pid) }));
  return { processes, verified: !incomplete && processes.length > 0 && processes.every(p => p.state === 'pid-absent') };
}

export function configurePrivatePostgres(pgData) {
  // All diagnostic clients use loopback TCP; distro socket defaults may be root-owned.
  appendFileSync(join(pgData, 'postgresql.conf'), "\nunix_socket_directories = ''\n");
}

export function redact(text) {
  return text.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '[database]')
    .replace(/\b(?:mat_|mpat_|mpt_)[A-Za-z0-9_-]+/g, '[token]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt]')
    .replace(/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,"}]+/gi, '$1[redacted]');
}

export function verifyCandidate(candidate, env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted')
    throw new Error('Service lifecycle is restricted to disposable GitHub-hosted runners');
  const target = validateTarget(env.DIAGNOSTIC_TARGET_SHA);
  const actual = capture('git', ['rev-parse', 'HEAD'], candidate);
  if (actual !== target) throw new Error('Candidate checkout does not match the requested full SHA');
  if (capture('git', ['status', '--porcelain', '--untracked-files=no'], candidate))
    throw new Error('Candidate has tracked changes');
  for (const file of ['.env', '.env.worktree', 'server/.env'])
    if (existsSync(join(candidate, file))) throw new Error('Candidate contains a local environment file');
  if (!existsSync(join(candidate, 'e2e/desktop/isolation.cjs')))
    throw new Error('Candidate predates the native isolation contract');
  return target;
}

function signalGroup(child, signal) {
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// Only process groups created by this driver can be passed to this function.
export async function stopOwned(child, descendants = false) {
  if (!child?.pid || (!descendants && (child.exitCode !== null || child.signalCode !== null))) return;
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    signalGroup(child, 'SIGTERM');
    await Promise.race([new Promise((done) => child.once('close', done)), new Promise((done) => setTimeout(done, 3000))]);
    // The process leader may exit before its descendants.
    signalGroup(child, 'SIGKILL');
  }
}

export async function runCommand(file, args, { cwd, env, log, timeoutMs = 600000, background = false, fileOutput = false, cleanupGroup = false, onEvent = () => {}, onOutput = () => {} }) {
  const started = Date.now();
  let child, writeError, exit, spawnError;
  // Drain both pipes even after a failed write. The worker can still finish its
  // fixture teardown within the original deadline. Never throw from an event.
  const emit = (event, fields = {}) => {
    try { onEvent({ event, at: new Date().toISOString(), elapsedMs: Date.now() - started, pid: child?.pid, ...fields }); }
    catch (error) { writeError ??= { stream: 'lifecycle', code: error.code ?? 'UNKNOWN' }; }
  };
  emit('start');
  // A daemon spawned by pg_ctl can inherit stdout handles beyond the launcher's exit.
  // Regular files preserve its output without holding Node's pipe-close completion open.
  const descriptor = fileOutput ? openSync(log, 'a') : undefined;
  try {
    child = spawn(file, args, { cwd, env, detached: process.platform !== 'win32',
      stdio: descriptor === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', descriptor, descriptor] });
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
  child.once('spawn', () => emit('spawn'));
  child.once('exit', (code, signal) => { exit = { code, signal }; emit('exit', exit); });
  for (const stream of ['stdout', 'stderr']) child[stream]?.on('data', (data) => {
    if (writeError) return;
    try { appendFileSync(log, data); onOutput(data, stream); }
    catch (error) {
      writeError = { stream, code: error.code ?? 'UNKNOWN' };
      emit('write-error', writeError);
    }
  });
  const completion = new Promise((done) => {
    child.once('error', (error) => { spawnError = error.code; emit('error', { code: spawnError }); });
    child.once('close', (code, signal) => {
      emit('close', { code, signal });
      done({ code: spawnError ? 1 : code ?? 1, signal, elapsedMs: Date.now() - started,
        pid: child.pid, exit, closed: true, spawnError, writeError });
    });
  });
  if (background) return { child, completion };
  let timedOut = false, termination;
  const timer = setTimeout(() => {
    timedOut = true; emit('timeout'); emit('terminate-start');
    termination = stopOwned(child, cleanupGroup).then(() => emit('terminate-end'), (error) => {
      emit('terminate-error', { code: error.code });
      return { error: redact(error.message) };
    });
  }, timeoutMs);
  try {
    const result = await completion;
    const stopped = await termination;
    return { ...result, timedOut, ...(stopped?.error ? { terminationError: stopped.error } : {}) };
  } finally {
    clearTimeout(timer);
    if (cleanupGroup && child.pid && !timedOut && process.platform !== 'win32') signalGroup(child, 'SIGKILL');
  }
}

export function assertStageSuccess(name, result) {
  if (result.writeError) throw new Error(`${name} ${result.writeError.stream} write failed: ${result.writeError.code}`);
  if (result.timedOut) throw new Error(`${name} exceeded its deadline (exit ${result.code})`);
  if (result.code !== 0) throw new Error(`${name} failed with exit ${result.code}`);
}

export async function stopService(service, receipt) {
  const { child, completion } = service;
  receipt.pid = child.pid;
  receipt.terminationRequested = !!child.pid && child.exitCode === null && child.signalCode === null;
  if (receipt.terminationRequested) await stopOwned(child);
  const result = await completion;
  Object.assign(receipt, { exit: result.exit, closed: result.closed, writeError: result.writeError });
  if (!result.exit || !result.closed || result.writeError) throw new Error('Service exit, close or log incomplete');
}

export function loopbackReachable(port) {
  return new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (value) => { socket.destroy(); done(value); };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false));
  });
}

async function postgresObservation(pgData, privateDir) {
  const reachable = await loopbackReachable(15439);
  const pidFile = join(pgData, 'postmaster.pid'), serverLog = join(privateDir, 'postgres.log');
  let postmasterPID;
  try { const value = readFileSync(pidFile, 'utf8').split('\n')[0]; if (/^\d+$/.test(value)) postmasterPID = Number(value); } catch { /* Not created or already removed. */ }
  return { reachable, postmasterPID, pidFileExists: existsSync(pidFile),
    serverTail: existsSync(serverLog) ? redact(readFileSync(serverLog, 'utf8').slice(-8192)) : '' };
}

export function verifyAPI(health, candidate, pid) {
  if (health.status !== 'ok' || health.commit !== candidate || health.pid !== pid)
    throw new Error('Health response is not from the owned candidate API process');
}

export function summarizeTests(result) {
  const tests = [];
  const visit = (suites) => {
    for (const suite of suites ?? []) {
      for (const spec of suite.specs ?? []) for (const test of spec.tests ?? [])
        tests.push({ title: spec.title, file: spec.file, status: test.status,
          results: (test.results ?? []).map(({ status, duration }) => ({ status, duration })) });
      visit(suite.suites);
    }
  };
  visit(result.suites);
  return { stats: result.stats, tests };
}

function copyVisuals(from, to) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const input = join(from, entry.name), output = join(to, entry.name);
    if (entry.isDirectory()) { mkdirSync(output, { recursive: true }); copyVisuals(input, output); }
    else if (entry.isFile() && /\.(png|webm)$/.test(entry.name)) copyFileSync(input, output);
  }
}

export async function prepareDesktopVideo(step, workload, env, platform = process.platform) {
  if (!workload && platform === 'linux' && env.DIAGNOSTIC_NATIVE_PLATFORM === 'ubuntu-latest') {
    await step('playwright-ffmpeg', process.execPath, [join(source, 'scripts/prepare-desktop-ffmpeg.mjs')]);
  }
}

export async function diagnose(candidate, reportDir, env = process.env, workload) {
  candidate = resolve(candidate); reportDir = resolve(reportDir);
  if (existsSync(reportDir)) throw new Error('Report directory must be new');
  mkdirSync(join(reportDir, 'public'), { recursive: true });
  const privateDir = join(reportDir, 'private'); mkdirSync(privateDir);
  const report = { workflowSHA: env.DIAGNOSTIC_WORKFLOW_SHA, workflowRef: env.DIAGNOSTIC_WORKFLOW_REF,
    eventSHA: env.DIAGNOSTIC_EVENT_SHA, requestedCandidate: env.DIAGNOSTIC_TARGET_SHA,
    platform: process.platform, arch: process.arch, kernel: release(), cpuCount: cpus().length,
    memoryBytes: totalmem(), runnerImage: env.ImageOS, runnerImageVersion: env.ImageVersion,
    node: process.version, scope: workload?.scope ?? 'Native Electron core documents; no mobile, converter, Stage, or S3 coverage',
    specs: workload?.specs ?? coreSpecs, resourcesBefore: nativeHostResources(candidate), stages: [], exitCode: 1 };
  let api, pgStarted = false, pgCtl, pgData, runtimeEnv, postmasterPID;
  const checkpoint = () => writeFileSync(join(reportDir, 'public', 'report.json'), JSON.stringify(report, null, 2));
  const step = async (name, file, args, options = {}) => {
    const log = join(privateDir, `${name}.log`);
    const events = join(reportDir, 'public', 'lifecycle.jsonl');
    const emit = (event) => {
      appendFileSync(events, JSON.stringify({ stage: name, ...event }) + '\n');
      options.onEvent?.(event);
    };
    let publishError;
    const observe = async () => {
      if (existsSync(log)) writeFileSync(join(reportDir, 'public', `${name}.log`), redact(readFileSync(log, 'utf8')));
      if (name.startsWith('postgres-') && pgData) emit({ event: 'postgres-observation', at: new Date().toISOString(), ...await postgresObservation(pgData, privateDir) });
    };
    report.activeStage = { name, startedAt: new Date().toISOString() }; checkpoint();
    let pending = Promise.resolve();
    const publish = () => { pending = pending.then(observe).catch((error) => {
      publishError ??= { stream: 'publication', code: error.code ?? 'UNKNOWN' };
    }); };
    const timer = setInterval(publish, 5000);
    let result;
    try { result = await runCommand(file, args, { cwd: candidate, env: runtimeEnv, log, ...options, onEvent: emit }); }
    finally { clearInterval(timer); publish(); await pending; }
    result.writeError ??= publishError;
    report.stages.push({ name, ...result, ok: !result.writeError && !result.timedOut && result.code === 0 });
    report.activeStage = null; checkpoint();
    console.log(`${name}: exit=${result.code} duration=${result.elapsedMs}ms timedOut=${result.timedOut}`);
    assertStageSuccess(name, result);
    return result;
  };
  try {
    report.candidate = verifyCandidate(candidate, env);
    if (!workload) {
      report.experiment = desktopExperiment(env);
      report.specs = report.experiment.specs;
      if (report.experiment.scope === 'first') report.scope = 'Single original columns scenario';
      if (report.experiment.scope === 'first' && report.experiment.mode === 'page-first') {
        report.scope = 'Single original columns scenario with passive driver observation';
        if (report.candidate !== env.DIAGNOSTIC_WORKFLOW_SHA || !existsSync(join(candidate, 'e2e/desktop/driver-observer.cjs')))
          throw new Error('Columns observation needs matching instrumented source and candidate');
      }
      if (report.experiment.mode === 'no-page-probe' && !readFileSync(join(candidate, 'e2e/desktop/renderer-context.ts'), 'utf8').includes('no-page-probe'))
        throw new Error('Candidate does not implement the requested probe experiment');
      report.buildIdentity = desktopBuildIdentity(join(candidate, 'apps/desktop/out'));
    }
    report.sourceCheckout = capture('git', ['rev-parse', 'HEAD'], source);
    if (report.sourceCheckout !== validateTarget(env.DIAGNOSTIC_WORKFLOW_SHA)) throw new Error('Workflow source checkout mismatch');
    report.lockSHA256 = hash(join(candidate, 'pnpm-lock.yaml'));
    const ext = process.platform === 'win32' ? '.exe' : '';
    if (!env.PG_BIN) throw new Error('PG_BIN capability is missing');
    const pg = (name) => join(env.PG_BIN, name + ext);
    report.postgres = capture(pg('postgres'), ['--version'], candidate);
    report.go = capture('go', ['version'], candidate);
    if (!workload) report.electron = JSON.parse(readFileSync(join(candidate, 'apps/desktop/node_modules/electron/package.json'), 'utf8')).version;
    pgData = join(privateDir, 'pg'); pgCtl = pg('pg_ctl');
    const database = 'postgres://multica@127.0.0.1:15439/native_documents?sslmode=disable';
    runtimeEnv = { ...env, DATABASE_URL: database, PORT: '18124', APP_ENV: 'development',
      JWT_SECRET: randomBytes(32).toString('hex'), MULTICA_DEV_VERIFICATION_CODE: '888888',
      LOCAL_UPLOAD_DIR: join(privateDir, 'uploads'), LOCAL_UPLOAD_BASE_URL: 'http://127.0.0.1:18124',
      FRONTEND_ORIGIN: 'http://127.0.0.1:13044', CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:13044',
      MULTICA_APP_URL: 'http://127.0.0.1:13044', NEXT_PUBLIC_API_URL: 'http://127.0.0.1:18124',
      S3_BUCKET: '', REDIS_URL: '',
      GOFLAGS: '-p=1', GOMAXPROCS: '2', GOMEMLIMIT: '2GiB', CGO_ENABLED: '0',
      MULTICA_E2E_FAKE_CLI: join(privateDir, 'fake-cli' + ext),
      DESKTOP_E2E_PROFILE_DIR: join(privateDir, 'profiles'),
      DESKTOP_E2E_OUTPUT_DIR: join(privateDir, 'results'),
      PLAYWRIGHT_JSON_OUTPUT_NAME: join(privateDir, 'results.json') };
    await prepareDesktopVideo(step, workload, runtimeEnv);
    await step('initdb', pg('initdb'), ['-D', pgData, '--auth=trust', '--username=multica', '--encoding=UTF8', '--locale=C']);
    configurePrivatePostgres(pgData);
    report.postgresTransport = '127.0.0.1 TCP; Unix sockets disabled';
    // Attempt cleanup even if startup times out after PostgreSQL has launched.
    pgStarted = true;
    await step('postgres-start', pgCtl, ['-D', pgData, '-l', join(privateDir, 'postgres.log'), '-o', '-h 127.0.0.1 -p 15439', '-w', 'start'], { fileOutput: true });
    postmasterPID = (await postgresObservation(pgData, privateDir)).postmasterPID;
    await step('database', pg('createdb'), ['-h', '127.0.0.1', '-p', '15439', '-U', 'multica', 'native_documents']);
    await step('migrate', 'go', ['run', './cmd/migrate', 'up'], { cwd: join(candidate, 'server') });
    report.migration = capture(pg('psql'), [database, '-Atc', 'SELECT max(version) FROM schema_migrations'], candidate);
    if (!workload) await step('fake-cli', 'go', ['build', '-o', runtimeEnv.MULTICA_E2E_FAKE_CLI, join(source, 'scripts/fixtures/desktop-cli.go')]);
    const apiFile = join(privateDir, 'api' + ext);
    await step('api-build', 'go', ['build', '-ldflags', `-X main.commit=${report.candidate}`, '-o', apiFile, './cmd/server'], { cwd: join(candidate, 'server') });
    api = await runCommand(apiFile, [], { cwd: join(candidate, 'server'), env: runtimeEnv, log: join(privateDir, 'api.log'), background: true });
    const deadline = Date.now() + 60000;
    let ready = false;
    while (Date.now() < deadline && api.child.exitCode === null && api.child.signalCode === null) {
      try { ready = (await fetch('http://127.0.0.1:18124/healthz', { signal: AbortSignal.timeout(1000) })).ok; } catch { /* Readiness remains false. */ }
      if (ready) break;
      await new Promise((done) => setTimeout(done, 500));
    }
    if (!ready) throw new Error('Isolated API readiness failed');
    report.apiHealth = await (await fetch('http://127.0.0.1:18124/health', { signal: AbortSignal.timeout(1000) })).json();
    verifyAPI(report.apiHealth, report.candidate, api.child.pid);
    if (workload) await workload.run({ candidate, source, reportDir, privateDir, report, env: runtimeEnv, step });
    else {
      const rootRequire = createRequire(join(candidate, 'package.json'));
      report.resourcesBeforeElectron = nativeHostResources(candidate);
      await step('electron', process.execPath, [rootRequire.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.desktop.config.ts', ...report.experiment.specs, ...report.experiment.args,
        `--reporter=line,json,${join(source, 'scripts/native-progress-reporter.mjs')}`], { timeoutMs: 1200000 });
    }
    report.exitCode = 0;
  } catch (error) {
    report.error = redact(error.message);
  } finally {
    if (report.cleanupError) report.exitCode = 1;
    report.driverCleanup = { startedMs: performance.now() };
    try { if (api) await stopService(api, report.driverCleanup.api = {}); }
    catch (error) { report.cleanupError = redact(error.message); report.exitCode = 1; }
    if (pgStarted) try {
      const pg = report.driverCleanup.postgres = { pid: postmasterPID, stopRequested: true, stopped: false };
      await step('postgres-stop', pgCtl, ['-D', pgData, '-m', 'fast', '-w', 'stop']);
      pg.stopped = !existsSync(join(pgData, 'postmaster.pid')) && (!postmasterPID || processState(postmasterPID) === 'pid-absent');
      if (!pg.stopped) throw new Error('Postgres shutdown not confirmed');
    }
    catch (error) { report.cleanupError = redact(error.message); report.exitCode = 1; }
    report.driverCleanup.apiReachable = await loopbackReachable(18124);
    report.driverCleanup.postgresReachable = await loopbackReachable(15439);
    report.driverCleanup.finishedMs = performance.now();
    if ((api && report.driverCleanup.apiReachable) || (pgStarted && report.driverCleanup.postgresReachable)) report.exitCode = 1;
    const rawResult = join(privateDir, 'results.json');
    if (!workload) {
      if (existsSync(rawResult)) try {
        report.tests = summarizeTests(JSON.parse(readFileSync(rawResult, 'utf8')));
        if (!report.tests.tests.length || report.tests.stats?.skipped || report.tests.stats?.unexpected || report.tests.stats?.flaky) report.exitCode = 1;
      }
      catch { report.resultError = 'Invalid or interrupted Playwright JSON'; report.exitCode = 1; }
      else if (report.exitCode === 0) { report.resultError = 'Missing Playwright JSON'; report.exitCode = 1; }
    }
    for (const name of ['api', 'postgres']) {
      const log = join(privateDir, `${name}.log`);
      if (existsSync(log)) writeFileSync(join(reportDir, 'public', `${name}.log`), redact(readFileSync(log, 'utf8')));
    }
    copyVisuals(join(privateDir, 'results'), join(reportDir, 'public', 'visuals'));
    if (!workload && report.buildIdentity) {
      report.runtimeIdentities = [];
      if (report.experiment.scope === 'first') report.rendererCleanup = [];
      const profiles = join(privateDir, 'profiles');
      if (existsSync(profiles)) for (const entry of readdirSync(profiles, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        report.rendererCleanup?.push(rendererCleanup(join(profiles, entry.name)));
        const file = join(profiles, entry.name, 'product-identity.json');
        try {
          const identity = JSON.parse(readFileSync(file, 'utf8'));
          if (/^[0-9a-f]{64}$/.test(identity.sha256) && Number.isInteger(identity.files) && Number.isInteger(identity.pid))
            report.runtimeIdentities.push({ sha256: identity.sha256, files: identity.files, pid: identity.pid });
        } catch { /* Aborted launch or an older candidate may not provide runtime evidence. */ }
      }
      report.runtimeIdentityVerified = report.runtimeIdentities.length > 0 && report.runtimeIdentities.every(value => value.sha256 === report.buildIdentity.sha256 && value.files === report.buildIdentity.files);
      if (!report.runtimeIdentityVerified && existsSync(join(candidate, 'e2e/desktop/build-identity.cjs'))) report.exitCode = 1;
    }
    report.resourcesAfter = nativeHostResources(candidate);
    if (api) report.ownedAPI = { pid: api.child.pid, exitCode: api.child.exitCode, signal: api.child.signalCode,
      exited: api.child.exitCode !== null || api.child.signalCode !== null };
    if (report.runtimeIdentities) report.ownedElectron = report.runtimeIdentities.map(({ pid }) => ({ pid, state: processState(pid) }));
    if (report.experiment?.scope === 'first' &&
        (report.rendererCleanup?.length !== 1 || !report.rendererCleanup[0].verified)) report.exitCode = 1;
    writeFileSync(join(reportDir, 'public', 'report.json'), JSON.stringify(report, null, 2));
    // Traces contain authentication, profiles contain tokens, and the cluster is synthetic.
    // All are confined to this newly created directory; none are artifact inputs.
    if (!report.cleanupError) try { rmSync(privateDir, { recursive: true }); }
    catch (error) { report.driverCleanup.directoryError = error.code; report.exitCode = 1; }
    report.privateDirectoryRemoved = !existsSync(privateDir);
    checkpoint();
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [candidate, report] = process.argv.slice(2);
  if (!candidate || !report) throw new Error('Usage: native-desktop-diagnostic.mjs <candidate> <new-report-directory>');
  diagnose(candidate, report).then((result) => { console.log(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode; })
    .catch((error) => { console.error(redact(error.message)); process.exitCode = 1; });
}
