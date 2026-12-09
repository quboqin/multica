#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateTarget } from './web-build-diagnostic.mjs';

export const coreSpecs = [
  'e2e/desktop/documents.spec.ts',
  'e2e/desktop/manual-merge.spec.ts',
  'e2e/desktop/columns.spec.ts',
  'e2e/desktop/readonly-draft.spec.ts',
];
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const capture = (file, args, cwd) => execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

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

// Only process groups created by this driver can be passed to this function.
export async function stopOwned(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await Promise.race([new Promise((done) => child.once('close', done)), new Promise((done) => setTimeout(done, 3000))]);
    // The process leader may exit before its descendants.
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

export async function runCommand(file, args, { cwd, env, log, timeoutMs = 600000, background = false }) {
  const started = Date.now();
  const child = spawn(file, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (data) => appendFileSync(log, data));
  child.stderr.on('data', (data) => appendFileSync(log, data));
  const completion = new Promise((done) => {
    child.once('error', (error) => done({ code: 1, error: error.message, elapsedMs: Date.now() - started }));
    child.once('close', (code, signal) => done({ code: code ?? 1, signal, elapsedMs: Date.now() - started }));
  });
  if (background) return { child, completion };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void stopOwned(child); }, timeoutMs);
  try { return { ...await completion, timedOut }; } finally { clearTimeout(timer); }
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
    specs: workload?.specs ?? coreSpecs, stages: [], exitCode: 1 };
  let api, pgStarted = false, pgCtl, pgData, runtimeEnv;
  const step = async (name, file, args, options = {}) => {
    const log = join(privateDir, `${name}.log`);
    const result = await runCommand(file, args, { cwd: candidate, env: runtimeEnv, log, ...options });
    report.stages.push({ name, ...result });
    if (existsSync(log)) writeFileSync(join(reportDir, 'public', `${name}.log`), redact(readFileSync(log, 'utf8')));
    console.log(`${name}: exit=${result.code} duration=${result.elapsedMs}ms`);
    if (result.code !== 0) throw new Error(`${name} failed with exit ${result.code}`);
    return result;
  };
  try {
    report.candidate = verifyCandidate(candidate, env);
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
    await step('initdb', pg('initdb'), ['-D', pgData, '--auth=trust', '--username=multica', '--encoding=UTF8', '--locale=C']);
    configurePrivatePostgres(pgData);
    report.postgresTransport = '127.0.0.1 TCP; Unix sockets disabled';
    // Attempt cleanup even if startup times out after PostgreSQL has launched.
    pgStarted = true;
    await step('postgres-start', pgCtl, ['-D', pgData, '-l', join(privateDir, 'postgres.log'), '-o', '-h 127.0.0.1 -p 15439', '-w', 'start']);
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
      await step('electron', process.execPath, [rootRequire.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.desktop.config.ts', ...coreSpecs,
        `--reporter=line,json,${join(source, 'scripts/native-progress-reporter.mjs')}`], { timeoutMs: 1200000 });
    }
    report.exitCode = 0;
  } catch (error) {
    report.error = redact(error.message);
  } finally {
    try { await stopOwned(api?.child); if (api) await api.completion; }
    catch (error) { report.cleanupError = redact(error.message); report.exitCode = 1; }
    if (pgStarted) try { await step('postgres-stop', pgCtl, ['-D', pgData, '-m', 'fast', '-w', 'stop']); }
    catch (error) { report.cleanupError = redact(error.message); report.exitCode = 1; }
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
    writeFileSync(join(reportDir, 'public', 'report.json'), JSON.stringify(report, null, 2));
    // Traces contain authentication, profiles contain tokens, and the cluster is synthetic.
    // All are confined to this newly created directory; none are artifact inputs.
    if (!report.cleanupError) rmSync(privateDir, { recursive: true });
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [candidate, report] = process.argv.slice(2);
  if (!candidate || !report) throw new Error('Usage: native-desktop-diagnostic.mjs <candidate> <new-report-directory>');
  diagnose(candidate, report).then((result) => { console.log(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode; })
    .catch((error) => { console.error(redact(error.message)); process.exitCode = 1; });
}
