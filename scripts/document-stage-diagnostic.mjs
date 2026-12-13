#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { verifyCandidate, runCommand, redact } from './native-desktop-diagnostic.mjs';
import { stageCompose, stageImages, stagePhase } from './document-stage-plan.mjs';
import { createLoopbackRelay } from './go-diagnostic-converter.mjs';

import { nativeHostResources } from './native-host-resources.mjs';
import { nextIdentityCommand } from './stage-runtime-identity.mjs';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const capture = (cmd, args, cwd, env) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export async function verifyConverters(candidate, publicDir, officeURL, plantURL, request = fetch) {
  const form = new FormData();
  form.append('files', new Blob([readFileSync(join(candidate, 'e2e/fixtures/office/sample.docx'))]), 'sample.docx');
  const pdf = await request(`${officeURL}/forms/libreoffice/convert`, { method: 'POST', body: form, signal: AbortSignal.timeout(65000) });
  if (!pdf.ok) throw new Error(`Private PDF conversion failed: ${pdf.status}`);
  const pdfBytes = Buffer.from(await pdf.arrayBuffer());
  if (pdfBytes.length < 1000 || pdfBytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid private PDF output');
  const png = await request(`${plantURL}/png`, { method: 'POST', body: '@startuml\nAlice -> Bob: Stage 中文\n@enduml', signal: AbortSignal.timeout(10000) });
  if (!png.ok) throw new Error(`Private PlantUML conversion failed: ${png.status}`);
  const pngBytes = Buffer.from(await png.arrayBuffer());
  if (!pngBytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid private PNG output');
  writeFileSync(join(publicDir, 'converter.pdf'), pdfBytes);
  writeFileSync(join(publicDir, 'converter.png'), pngBytes);
  return Object.fromEntries([['pdf', pdfBytes], ['png', pngBytes]].map(([kind, bytes]) =>
    [kind, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }]));
}

export function analysisParsers(candidate) {
  const text = readFileSync(join(candidate, 'server/internal/diagramanalysis/mermaid.go'), 'utf8');
  return Object.fromEntries(['Mermaid', 'PlantUML'].map((name) => {
    const parser = text.match(new RegExp(`const ${name}Parser = "([^"\\r\\n]+)"`))?.[1];
    if (!parser) throw new Error(`Candidate lacks ${name} analysis protocol`);
    return [name.toLowerCase(), parser];
  }));
}

export async function verifyAnalyzers(urls, parsers, request = fetch) {
  const evidence = {};
  for (const [name, source] of [
    ['mermaid', 'flowchart LR\nA[中文] --> B'],
    ['plantuml', '@startuml\nAlice -> Bob: 中文\n@enduml'],
  ]) {
    const started = performance.now();
    const response = await request(`${urls[name]}/analyze`, { method: 'POST', body: source, signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Private ${name} analysis failed: ${response.status}`);
    const reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 8192) throw new Error(`Private ${name} metadata exceeds bound`);
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel(); }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const categories = { nodes: 2, edges: 1, containers: 0, notes: 0, activations: 0, destructions: 0, branches: 0, events: 0, dataItems: 0, series: 0 };
    if (result.contract !== 'diagram-elements-v1' || result.parser !== parsers[name] ||
        result.status !== 'counted' || result.count !== 3 || result.kind !== (name === 'mermaid' ? 'flowchart-v2' : 'sequence') ||
        result.sourceHash !== createHash('sha256').update(source).digest('hex') ||
        !result.categories || Object.keys(result.categories).length !== Object.keys(categories).length ||
        Object.entries(categories).some(([key, value]) => result.categories[key] !== value))
      throw new Error(`Private ${name} analysis protocol mismatch`);
    evidence[name] = { parser: result.parser, contract: result.contract, sourceHash: result.sourceHash,
      kind: result.kind, count: result.count, categories: result.categories, elapsedMs: performance.now() - started };
  }
  return evidence;
}

// Never publish raw titles, annotations, attachments, paths or assertion messages.
export function collectWorkload(report, privateDir, publicDir) {
  const workload = report.stages.find(stage => stage.name === 'workload');
  if (!workload) return;
  const fail = () => { report.exitCode ||= 1; };
  if (workload.code !== 0) report.exitCode = workload.code;
  if (workload.timedOut) fail();
  const file = join(privateDir, 'results.json');
  if (!existsSync(file)) {
    report.resultError = 'missing';
    fail();
  } else {
    try {
      const results = JSON.parse(readFileSync(file, 'utf8'));
      const cases = [];
      function visit(suite) {
        for (const spec of suite.specs ?? []) {
          const name = basename(spec.file);
          const id = name === 'document-sheet-capacity.spec.ts' ? 'sheet-10000'
            : name === 'ui.spec.ts' && spec.title.startsWith('confirmed changes') ? 'online'
            : name === 'ui.spec.ts' && spec.title.startsWith('a cold 2 MiB') ? 'mixed'
            : name === 'auth.spec.ts' ? 'auth' : name === 'documents.spec.ts' ? 'documents' : 'other';
          for (const test of spec.tests) {
            for (const result of test.results) {
              if (!['passed', 'failed', 'timedOut', 'skipped', 'interrupted'].includes(result.status)
                  || !Number.isFinite(result.duration) || result.duration < 0) throw new Error();
              cases.push({ id, status: result.status, elapsedMs: result.duration });
            }
          }
        }
        for (const child of suite.suites ?? []) visit(child);
      }
      visit(results);
      const stats = {};
      for (const key of ['expected', 'unexpected', 'skipped', 'flaky', 'duration']) {
        const value = results.stats[key];
        if (!Number.isFinite(value) || value < 0) throw new Error();
        stats[key] = value;
      }
      report.tests = stats;
      report.cases = cases;
      const ids = report.phase === 'ui' ? ['sheet-10000', 'online', 'mixed'] : [report.phase === 'auth' ? 'auth' : 'documents'];
      if (stats.expected !== ids.length || stats.unexpected || stats.skipped || stats.flaky || results.errors?.length
          || cases.length !== ids.length || ids.some(id => !cases.some(c => c.id === id && c.status === 'passed'))) fail();
    } catch {
      report.resultError = 'invalid';
      fail();
    }
  }
  const browser = join(privateDir, 'browser');
  report.screenshots = [];
  if (existsSync(browser)) {
    for (const entry of readdirSync(browser, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !['sheet-capacity.png', 'online-viewer.png', 'mixed-editable.png'].includes(entry.name)) continue;
      const target = join(publicDir, 'screenshots', entry.name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(entry.parentPath, entry.name), target);
      report.screenshots.push(entry.name);
    }
  }
  if (report.cases?.some(c => c.id === 'sheet-10000' && c.status === 'passed') && !report.screenshots.includes('sheet-capacity.png')) {
    report.screenshotError = 'missing sheet evidence';
    fail();
  }
}

export async function diagnoseStage(candidate, output, env = process.env) {
  candidate = resolve(candidate); output = resolve(output);
  const phase = stagePhase(env.DIAGNOSTIC_STAGE_PHASE);
  if (process.platform !== 'linux') throw new Error('Stage requires the standard Linux runner');
  if (existsSync(output)) throw new Error('Stage report directory must be new');
  const privateDir = join(output, 'private'), publicDir = join(output, 'public');
  mkdirSync(privateDir, { recursive: true }); mkdirSync(publicDir);
  const project = `document-stage-${randomUUID().slice(0, 12)}`;
  const report = { phase: env.DIAGNOSTIC_STAGE_PHASE, parameters: phase, project,
    requestedCandidate: env.DIAGNOSTIC_TARGET_SHA, workflowSHA: env.DIAGNOSTIC_WORKFLOW_SHA,
    runner: { kernel: release(), arch: process.arch, cpuCount: cpus().length, memoryBytes: totalmem(), image: env.ImageOS, version: env.ImageVersion },
    resources: [{ phase: 'start', ...nativeHostResources(candidate) }],
    images: stageImages, stages: [], exitCode: 1,
    scope: 'API save latency and version growth in disposable production-image topology; not UI visibility, mixed-page readiness, real S3 or full Stage acceptance' };
  const jwt = randomBytes(32).toString('hex');
  const runtimeEnv = { ...env, JWT_SECRET: jwt, POSTGRES_DB: 'stage_documents', POSTGRES_USER: 'multica', POSTGRES_PASSWORD: randomBytes(24).toString('hex') };
  const composeFile = join(privateDir, 'compose.json');
  const compose = ['compose', '-p', project, '-f', composeFile];
  let attempted = false, relay;
  const step = async (name, cmd, args, options = {}) => {
    const log = join(privateDir, `${name}.log`);
    const result = await runCommand(cmd, args, { cwd: candidate, env: runtimeEnv, log, ...options });
    report.stages.push({ name, ...result });
    if (existsSync(log)) writeFileSync(join(publicDir, `${name}.log`), redact(readFileSync(log, 'utf8')).replaceAll(jwt, '[jwt]').replaceAll(runtimeEnv.POSTGRES_PASSWORD, '[database-password]'));
    console.log(`${name}: exit=${result.code} duration=${result.elapsedMs}ms`);
    if (result.code !== 0) throw new Error(`${name} failed: ${result.code}`);
  };
  const container = (service) => capture('docker', [...compose, 'ps', '-q', service], candidate, runtimeEnv);
  const address = (service, network) => {
    const value = JSON.parse(capture('docker', ['inspect', container(service)], candidate, runtimeEnv))[0];
    if (value.Config.Labels['com.docker.compose.project'] !== project || !value.State.Running) throw new Error(`Invalid owned ${service}`);
    const ip = value.NetworkSettings.Networks[`${project}_${network}`]?.IPAddress;
    if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`Missing private ${service} IP`);
    return ip;
  };
  try {
    report.candidate = verifyCandidate(candidate, env);
    report.source = capture('git', ['rev-parse', 'HEAD'], source, env);
    if (report.source !== env.DIAGNOSTIC_WORKFLOW_SHA) throw new Error('Workflow source mismatch');
    const parsers = analysisParsers(candidate);
    report.lockSHA256 = createHash('sha256').update(readFileSync(join(candidate, 'pnpm-lock.yaml'))).digest('hex');
    if (!existsSync(join(candidate, 'playwright.stage.config.ts'))) throw new Error('Candidate predates Stage test contract');
    await step('image-build', 'docker', ['build', '--build-arg', `COMMIT=${report.candidate}`, '--build-arg', 'VERSION=stage', '-t', `${project}:candidate`, '.'], { timeoutMs: 1200000 });
    report.backendImage = capture('docker', ['image', 'inspect', `${project}:candidate`, '--format', '{{.Id}}'], candidate, env);
    if (env.DIAGNOSTIC_STAGE_PHASE === 'ui') {
      await step('frontend-build', 'docker', ['build', '-f', 'Dockerfile.web', '--build-arg', `NEXT_PUBLIC_APP_VERSION=${report.candidate}`, '-t', `${project}:frontend`, '.'], { timeoutMs: 1200000 });
      report.frontendImage = capture('docker', ['image', 'inspect', `${project}:frontend`, '--format', '{{.Id}}'], candidate, env);
      report.scope = 'Production Next browser: online visible latency, 2 MiB mixed-source edit readiness and full sheet capacity/draft protection; not full Stage or real S3';
    }
    const blankEnv = join(privateDir, 'empty.env'); writeFileSync(blankEnv, '');
    const analyses = {};
    report.analysisBuilds = {};
    for (const [name, dockerfile, file] of [
      ['mermaid', 'Dockerfile.mermaid', 'docker-compose.diagram-analysis.yml'],
      ['plantuml', 'Dockerfile.plantuml', 'docker/plantuml-analysis.compose.yml'],
    ]) {
      const bytes = readFileSync(join(candidate, dockerfile));
      await step(`${name}-image-build`, 'docker', ['build', '-f', dockerfile, '-t', `${project}:${name}`, '.'], { timeoutMs: 1200000 });
      const image = capture('docker', ['image', 'inspect', `${project}:${name}`, '--format', '{{.Id}}'], candidate, env);
      const definition = JSON.parse(capture('docker', ['compose', '-p', project, '--env-file', blankEnv, '-f', join(candidate, file), 'config', '--format', 'json'], candidate, runtimeEnv));
      analyses[name] = { image, service: definition.services[name] };
      report.analysisBuilds[name] = { candidate: report.candidate, image, parser: parsers[name],
        dockerfileSHA256: createHash('sha256').update(bytes).digest('hex'),
        baseImages: [...bytes.toString('utf8').matchAll(/^FROM (\S+)/gm)].map((match) => match[1]) };
    }
    const base = JSON.parse(capture('docker', ['compose', '-p', project, '--env-file', blankEnv, '-f', join(candidate, 'docker-compose.selfhost.yml'), 'config', '--format', 'json'], candidate, runtimeEnv));
    writeFileSync(composeFile, JSON.stringify(stageCompose(base, report.backendImage, jwt, report.frontendImage, analyses), null, 2), { mode: 0o600 });
    attempted = true;
    await step('services', 'docker', [...compose, 'up', '-d', '--wait', '--wait-timeout', '180'], { timeoutMs: 240000 });
    const apiURL = `http://${address('backend', 'default')}:8080`;
    const officeURL = `http://${address('office-preview', 'office-preview')}:3000`;
    const plantURL = `http://${address('plantuml', 'plantuml')}:8080`;
    const mermaidURL = `http://${address('mermaid', 'mermaid')}:8080`;
    let frontendURL;
    if (report.frontendImage) {
      const host = address('frontend', 'default');
      relay = await createLoopbackRelay(host, 3000, 13044);
      frontendURL = 'http://127.0.0.1:13044';
      report.frontendRelay = { target: `${host}:3000`, listener: relay.address };
    }
    for (const url of [`${apiURL}/health`, `${officeURL}/health`, `${plantURL}/health`, `${mermaidURL}/health`, ...(frontendURL ? [`${frontendURL}/login`] : [])]) {
      const until = Date.now() + 60000;
      let ready = false;
      while (Date.now() < until) {
        try { const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); ready = response.ok;
          if (ready && url === `${apiURL}/health`) { report.health = await response.json(); if (report.health.commit !== report.candidate) throw new Error('API candidate mismatch'); }
        } catch { ready = false; }
        if (ready) break;
        await new Promise((done) => setTimeout(done, 500));
      }
      if (!ready) throw new Error(`Private readiness failed: ${new URL(url).pathname}`);
    }
    if (report.frontendImage) {
      const reference = JSON.parse(capture('docker', ['run', '--rm', '--label', `com.docker.compose.project=${project}`, '--network', 'none', '--read-only', '--entrypoint', 'node', report.frontendImage, '-e', nextIdentityCommand], candidate, runtimeEnv));
      const running = JSON.parse(capture('docker', [...compose, 'exec', '-T', 'frontend', 'node', '-e', nextIdentityCommand], candidate, runtimeEnv));
      report.nextRuntime = { reference, running, matches: reference.commit === report.candidate && running.commit === report.candidate && reference.sha256 === running.sha256 && reference.files === running.files };
      if (!report.nextRuntime.matches) throw new Error('Next runtime artifact identity mismatch');
    }
    report.resources.push({ phase: 'before-workload', ...nativeHostResources(candidate) });
    report.migrations = capture('docker', [...compose, 'exec', '-T', 'postgres', 'psql', '-U', 'multica', '-d', 'stage_documents', '-Atc', 'SELECT max(version) FROM schema_migrations'], candidate, runtimeEnv);
    report.postgres = capture('docker', [...compose, 'exec', '-T', 'postgres', 'postgres', '--version'], candidate, runtimeEnv);
    report.actualImages = Object.fromEntries(['postgres', 'redis', 'office-preview', 'plantuml', 'mermaid', 'backend', ...(frontendURL ? ['frontend'] : [])].map((name) =>
      [name, capture('docker', ['inspect', container(name), '--format', '{{.Image}}'], candidate, runtimeEnv)]));
    report.extensions = capture('docker', [...compose, 'exec', '-T', 'postgres', 'psql', '-U', 'multica', '-d', 'stage_documents', '-Atc', 'SELECT extname,extversion FROM pg_extension ORDER BY extname'], candidate, runtimeEnv);
    report.fonts = capture('docker', [...compose, 'exec', '-T', 'office-preview', 'fc-list', '--format', '%{family}\n'], candidate, runtimeEnv).split('\n').sort();
    report.analyses = await verifyAnalyzers({ mermaid: mermaidURL, plantuml: plantURL }, parsers);
    report.converters = await verifyConverters(candidate, publicDir, officeURL, plantURL);
    const req = createRequire(join(candidate, 'package.json'));
    await step('workload', process.execPath, [req.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.stage.config.ts', '--reporter=line,json'], {
      timeoutMs: phase.timeoutMs,
      env: { ...runtimeEnv, DATABASE_URL: `postgres://multica:${runtimeEnv.POSTGRES_PASSWORD}@${address('postgres', 'default')}:5432/stage_documents?sslmode=disable`,
        NEXT_PUBLIC_API_URL: apiURL, MULTICA_DEV_VERIFICATION_CODE: '888888', OFFICE_PREVIEW_URL: officeURL, PLANTUML_URL: plantURL, MERMAID_ANALYSIS_URL: mermaidURL,
        STAGE_FRONTEND_URL: frontendURL, STAGE_BROWSER_OUTPUT: join(privateDir, 'browser'),
        STAGE_REPORT_FILE: join(publicDir, 'metrics.json'), PLAYWRIGHT_JSON_OUTPUT_NAME: join(privateDir, 'results.json') },
    });
    report.exitCode = 0;
  } catch (error) { report.error = redact(error.message); }
  finally {
    report.resources.push({ phase: 'after-workload-or-failure', ...nativeHostResources(candidate) });
    try {
      collectWorkload(report, privateDir, publicDir);
    } catch { report.evidenceError = 'workload evidence collection failed'; report.exitCode ||= 1; }
    try { if (relay) await relay.close(); }
    catch (error) { report.browserCleanupError = redact(error.message); report.exitCode ||= 1; }
    if (attempted) {
      try {
        await step('service-logs', 'docker', [...compose, 'logs', '--no-color', '--tail', '300']);
        const rawState = capture('docker', [...compose, 'ps', '-a', '--format', 'json'], candidate, runtimeEnv);
        const state = rawState.startsWith('[') ? JSON.parse(rawState) : rawState.split('\n').filter(Boolean).map((line) => JSON.parse(line));
        report.containers = state.map(({ Service, State, Health, ExitCode }) => ({ Service, State, Health, ExitCode }));
      } catch (error) { report.evidenceError = redact(error.message); report.exitCode ||= 1; }
      try {
        await step('cleanup', 'docker', [...compose, 'down', '--volumes', '--remove-orphans']);
        report.cleanupRemaining = Object.fromEntries([
          ['containers', ['ps', '-aq']], ['networks', ['network', 'ls', '-q']], ['volumes', ['volume', 'ls', '-q']],
        ].map(([name, args]) => [name, capture('docker', [...args, '--filter', `label=com.docker.compose.project=${project}`], candidate, runtimeEnv).split('\n').filter(Boolean)]));
        if (Object.values(report.cleanupRemaining).some((items) => items.length)) throw new Error('Owned Stage resources remain after cleanup');
      }
      catch (error) { report.cleanupError = redact(error.message); report.exitCode ||= 1; }
    }
    writeFileSync(join(publicDir, 'report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  diagnoseStage(process.argv[2], process.argv[3]).then((report) => { console.log(JSON.stringify(report, null, 2)); process.exitCode = report.exitCode; })
    .catch((error) => { console.error(redact(error.message)); process.exitCode = 1; });
}
