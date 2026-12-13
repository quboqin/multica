import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { createHash } from 'node:crypto';
import { stageCompose, stageImages, stagePhase } from './document-stage-plan.mjs';
import { collectWorkload, verifyConverters, verifyAnalyzers, analysisParsers } from './document-stage-diagnostic.mjs';

test('workflow preflight accepts every supported Stage phase and rejects invalid inputs', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const preflight = ci.jobs['document-stage-diagnostic'].steps.find((step) =>
    step.run?.includes('DIAGNOSTIC_STAGE_PHASE') && step.run.includes('DIAGNOSTIC_TARGET_SHA'));
  assert.ok(preflight);
  const run = (phase, sha) => spawnSync('bash', ['-e', '-c', preflight.run], {
    env: { ...process.env, DIAGNOSTIC_STAGE_PHASE: phase, DIAGNOSTIC_TARGET_SHA: sha },
    encoding: 'utf8',
  });
  for (const phase of ci.on.workflow_dispatch.inputs.stage_phase.options) {
    assert.doesNotThrow(() => stagePhase(phase));
    assert.equal(run(phase, 'a'.repeat(40)).status, 0, phase);
    assert.notEqual(run(phase, 'main').status, 0, 'candidate must remain a complete SHA');
  }
  for (const phase of ['', 'unknown', 'auth; true', 'ui\nauth'])
    assert.notEqual(run(phase, 'a'.repeat(40)).status, 0, phase);
});

test('Stage requires actual binary converter responses and rejects errors without skipping', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-converter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(verifyConverters(process.cwd(), dir, 'http://private-office', 'http://private-plant', async () => new Response('unavailable', { status: 503 })), /503/);
  await assert.rejects(verifyConverters(process.cwd(), dir, 'http://private-office', 'http://private-plant', async () => new Response('not PDF')), /Invalid private PDF/);
  const evidence = await verifyConverters(process.cwd(), dir, 'http://private-office', 'http://private-plant', async (url, options) => {
    if (url.includes('private-office')) {
      assert.ok(options.body instanceof FormData);
      assert.equal(options.body.get('files').name, 'sample.docx');
      return new Response('%PDF-' + 'f'.repeat(1000));
    }
    assert.equal(url, 'http://private-plant/png');
    return new Response(new Uint8Array([137,80,78,71,13,10,26,10,0]));
  });
  assert.equal(evidence.pdf.bytes, 1005);
  assert.equal(evidence.png.bytes, 9);
  assert.match(evidence.pdf.sha256, /^[a-f0-9]{64}$/);
});

test('Stage keeps load and one-hour growth independent without changing Go budgets', () => {
  assert.deepEqual(stagePhase('load'), { sessions: 10, commits: 100, bodyBytes: 65536, timeoutMs: 1200000 });
  assert.equal(stagePhase('growth').durationMs, 3600000);
  assert.equal(stagePhase('growth').intervalMs, 1500);
  assert.equal(stagePhase('ui').visibleP95Ms, 2000);
  assert.equal(stagePhase('ui').editableMs, 3000);
  assert.equal(stagePhase('ui').bodyBytes, 2 * 1024 * 1024);
  assert.deepEqual(stagePhase('auth'), { sessions: 10, timeoutMs: 1200000 });
  assert.equal(stagePhase('auth').commits, undefined);
  assert.throws(() => stagePhase('short-growth'));
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const job = ci.jobs['document-stage-diagnostic'];
  const selected = (event_name, target_sha, diagnostic) => Function('github', 'inputs', `return (${job.if.slice(3, -2)});`)({ event_name }, { target_sha, diagnostic });
  for (const event of ['push', 'pull_request', 'schedule', 'workflow_dispatch'])
    for (const mode of ['web', 'go', 'native-desktop', 'native-mobile', 'stage'])
      for (const sha of ['', 'a'.repeat(40)])
        assert.equal(selected(event, sha, mode), event === 'workflow_dispatch' && sha !== '' && mode === 'stage');
  const runner = (stage_phase) => Function('inputs', `return (${job['runs-on'].slice(3, -2)});`)({ stage_phase });
  assert.equal(runner('ui'), 'ubuntu-24.04');
  for (const phase of ['load', 'growth', 'auth']) assert.equal(runner(phase), 'ubuntu-latest');
  assert.equal(job['continue-on-error'], undefined);
  assert.deepEqual(job.permissions, { contents: 'read' });
  const checkouts = job.steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkouts[0].with.ref, '${{ github.workflow_sha }}');
  assert.equal(checkouts[1].with.ref, '${{ inputs.target_sha }}');
  assert.equal(ci.jobs['go-test-diagnostic']['timeout-minutes'], 60);
});

test('Stage UI uses the production frontend with same-origin private API and no published ports', () => {
  const original = parse(readFileSync('docker-compose.selfhost.yml', 'utf8'));
  const config = stageCompose(original, 'sha256:backend', 'synthetic-jwt', 'sha256:frontend', analysisFixtures());
  assert.equal(config.services.frontend.image, 'sha256:frontend');
  assert.equal(config.services.frontend.environment.REMOTE_API_URL, 'http://backend:8080');
  assert.equal(config.services.backend.environment.FRONTEND_ORIGIN, 'http://127.0.0.1:13044');
  assert.equal(config.services.backend.environment.CORS_ALLOWED_ORIGINS, 'http://127.0.0.1:13044');
  assert.ok(Object.values(config.services).every((service) => service.ports === undefined));
  assert.ok(Object.values(config.networks).every((network) => network.internal));
  assert.equal(config.services.plantuml.command, undefined);
  assert.deepEqual(config.services['office-preview'].command, original.services['office-preview'].command);
  assert.ok(original.services.frontend.ports);
});

test('Stage retains converter security, pins images and confines all networking and data', () => {
  const original = parse(readFileSync('docker-compose.selfhost.yml', 'utf8'));
  const config = stageCompose(original, 'sha256:fixture', 'synthetic-jwt', undefined, analysisFixtures());
  assert.deepEqual(Object.keys(config.services).sort(), ['backend', 'mermaid', 'office-preview', 'plantuml', 'postgres', 'redis']);
  assert.ok(Object.values(stageImages).every((image) => /@sha256:[a-f0-9]{64}$/.test(image)));
  assert.ok(Object.values(config.networks).every((network) => network.internal === true));
  assert.ok(Object.values(config.services).every((service) => service.ports === undefined && service.restart === 'no'));
  for (const service of ['office-preview']) {
    for (const field of ['command', 'entrypoint', 'read_only', 'tmpfs', 'cap_drop', 'security_opt', 'mem_limit', 'pids_limit', 'cpus', 'configs'])
      assert.deepEqual(config.services[service][field], original.services[service][field]);
  }
  assert.equal(config.services.backend.environment.S3_BUCKET, '');
  assert.equal(config.services.backend.environment.REDIS_URL, 'redis://redis:6379/0');
  assert.equal(config.services.backend.image, 'sha256:fixture');
  assert.ok(original.services.backend.ports);
});

function analysisFixtures() {
  return Object.fromEntries([
    ['mermaid', 'docker-compose.diagram-analysis.yml'],
    ['plantuml', 'docker/plantuml-analysis.compose.yml'],
  ].map(([name, file]) => [name, {
    service: parse(readFileSync(file, 'utf8')).services[name],
    image: 'sha256:' + (name === 'mermaid' ? 'a' : 'b').repeat(64),
  }]));
}

test('Stage uses candidate analysis images and connects only authorized backend peers', () => {
  const original = parse(readFileSync('docker-compose.selfhost.yml', 'utf8'));
  const before = structuredClone(original);
  const analyses = analysisFixtures();
  const config = stageCompose(original, 'sha256:backend', 'synthetic-jwt', undefined, analyses);
  for (const name of ['mermaid', 'plantuml']) {
    const service = config.services[name];
    assert.equal(service.image, analyses[name].image);
    assert.equal(service.build, undefined);
    assert.equal(service.configs, undefined);
    assert.equal(service.ports, undefined);
    assert.equal(service.volumes, undefined);
    for (const field of ['init', 'read_only', 'mem_limit', 'memswap_limit', 'cpus', 'pids_limit', 'security_opt', 'cap_drop', 'healthcheck'])
      assert.deepEqual(service[field], analyses[name].service[field]);
    assert.deepEqual(Object.keys(service.networks), [name]);
    assert.equal(config.networks[name].internal, true);
    assert.ok(name in config.services.backend.networks);
    assert.equal(config.services.backend.depends_on[name].condition, 'service_healthy');
  }
  assert.equal(config.services.backend.environment.MERMAID_ANALYSIS_URL, 'http://mermaid:8080');
  assert.equal(config.services.backend.environment.PLANTUML_URL, 'http://plantuml:8080');
  assert.equal(config.configs?.['plantuml-renderer'], undefined);
  assert.throws(() => stageCompose(original, 'backend', 'jwt'), /analysis/i);
  analyses.mermaid.image = 'latest';
  assert.throws(() => stageCompose(original, 'backend', 'jwt', undefined, analyses), /image/i);
  for (const field of ['ports', 'volumes', 'configs']) {
    const exposed = analysisFixtures();
    exposed.mermaid.service[field] = ['outside'];
    assert.throws(() => stageCompose(original, 'backend', 'jwt', undefined, exposed), /must not publish/);
  }
  assert.deepEqual(original, before);
});


test('Stage analyses require matching candidate protocols, exact bytes and real counts', async () => {
  const parsers = analysisParsers(process.cwd());
  const urls = { mermaid: 'http://private-mermaid', plantuml: 'http://private-plant' };
  const result = (url, options) => {
    const name = url.includes('mermaid') ? 'mermaid' : 'plantuml';
    assert.equal(options.method, 'POST');
    assert.ok(options.signal instanceof AbortSignal);
    return { contract: 'diagram-elements-v1', parser: parsers[name], status: 'counted',
      kind: name === 'mermaid' ? 'flowchart-v2' : 'sequence', count: 3,
      sourceHash: createHash('sha256').update(options.body).digest('hex'),
      categories: { nodes: 2, edges: 1, containers: 0, notes: 0, activations: 0, destructions: 0, branches: 0, events: 0, dataItems: 0, series: 0 } };
  };
  const seen = [];
  const evidence = await verifyAnalyzers(urls, parsers, async (url, options) => {
    seen.push(url);
    return Response.json(result(url, options));
  });
  assert.deepEqual(seen, ['http://private-mermaid/analyze', 'http://private-plant/analyze']);
  assert.equal(evidence.plantuml.parser, parsers.plantuml);
  assert.equal(evidence.mermaid.count, 3);
  assert.ok(evidence.mermaid.elapsedMs >= 0);
  for (const patch of [{ parser: 'old-runtime' }, { sourceHash: '0'.repeat(64) },
    { kind: 'unknown' }, { status: 'unsupported', count: null }, { count: 0 }, { categories: { nodes: 3 } }]) {
    await assert.rejects(verifyAnalyzers(urls, parsers, async (url, options) =>
      Response.json({ ...result(url, options), ...patch })), /protocol mismatch/);
  }
  for (const status of [404, 503, 504])
    await assert.rejects(verifyAnalyzers(urls, parsers, async () => new Response('', { status })), new RegExp(String(status)));
  let cancelled = false;
  await assert.rejects(verifyAnalyzers(urls, parsers, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(8193)); },
    cancel() { cancelled = true; },
  }))), /exceeds bound/);
  assert.equal(cancelled, true);
});


test('resolved candidate names cannot reuse another environment network or data volume', () => {
  const base = parse(readFileSync('docker-compose.selfhost.yml', 'utf8'));
  base.name = 'another-project';
  for (const [name, network] of Object.entries(base.networks)) network.name = `another-project_${name}`;
  for (const [name, volume] of Object.entries(base.volumes)) base.volumes[name] = { ...volume, name: `another-project_${name}` };
  const config = stageCompose(base, 'backend', 'jwt', undefined, analysisFixtures());
  assert.equal(config.name, undefined);
  for (const resources of [config.networks, config.volumes])
    assert.ok(Object.values(resources).every((resource) => resource.name === undefined));
  assert.equal(base.name, 'another-project');
  base.volumes.pgdata.external = true;
  assert.throws(() => stageCompose(base, 'backend', 'jwt', undefined, analysisFixtures()), /external resources/);
});

test('Stage retains safe individual results and the synthetic sheet screenshot when the last case fails', t => {
  const root = mkdtempSync(join(tmpdir(), 'stage-results-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'browser', 'private-id');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'sheet-capacity.png'), 'synthetic');
  writeFileSync(join(folder, 'private-id.png'), 'private-id');
  const specs = ['sheet', 'confirmed changes', 'a cold 2 MiB'].map((title, i) => ({
    file: i ? 'stage/ui.spec.ts' : 'document-sheet-capacity.spec.ts', title: title + ' private-id',
    tests: [{ results: [{ status: i === 2 ? 'failed' : 'passed', duration: 20 + i, error: 'private-id' }] }],
  }));
  const report = { phase: 'ui', stages: [{ name: 'workload', code: 7 }], exitCode: 1 };
  writeFileSync(join(root, 'results.json'), JSON.stringify({ suites: [{ suites: [{ specs }] }],
    stats: { expected: 2, unexpected: 1, skipped: 0, flaky: 0, duration: 80, path: 'private-id' } }));
  collectWorkload(report, root, root);
  assert.equal(report.exitCode, 7);
  assert.deepEqual(report.cases.map(c => [c.id, c.status, c.elapsedMs]),
    [['sheet-10000', 'passed', 20], ['online', 'passed', 21], ['mixed', 'failed', 22]]);
  assert.deepEqual(report.screenshots, ['sheet-capacity.png']);
  assert.equal(readFileSync(join(root, 'screenshots', 'sheet-capacity.png'), 'utf8'), 'synthetic');
  assert.ok(!JSON.stringify(report).includes('private-id'));
});

test('Stage reports missing and interrupted JSON separately without masking the workload exit', t => {
  const root = mkdtempSync(join(tmpdir(), 'stage-json-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [code, reason] of [[124, 'missing'], [0, 'invalid']]) {
    const report = { stages: [{ name: 'workload', code }], exitCode: 0 };
    if (!code) writeFileSync(join(root, 'results.json'), '{');
    collectWorkload(report, root, root);
    assert.equal(report.resultError, reason);
    assert.equal(report.exitCode, code || 1);
  }
});
