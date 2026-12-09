import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { stageCompose, stageImages, stagePhase } from './document-stage-plan.mjs';
import { verifyConverters } from './document-stage-diagnostic.mjs';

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
  const config = stageCompose(original, 'sha256:backend', 'synthetic-jwt', 'sha256:frontend');
  assert.equal(config.services.frontend.image, 'sha256:frontend');
  assert.equal(config.services.frontend.environment.REMOTE_API_URL, 'http://backend:8080');
  assert.equal(config.services.backend.environment.FRONTEND_ORIGIN, 'http://127.0.0.1:13044');
  assert.equal(config.services.backend.environment.CORS_ALLOWED_ORIGINS, 'http://127.0.0.1:13044');
  assert.ok(Object.values(config.services).every((service) => service.ports === undefined));
  assert.ok(Object.values(config.networks).every((network) => network.internal));
  assert.deepEqual(config.services.plantuml.command, original.services.plantuml.command);
  assert.deepEqual(config.services['office-preview'].command, original.services['office-preview'].command);
  assert.ok(original.services.frontend.ports);
});

test('Stage retains converter security, pins images and confines all networking and data', () => {
  const original = parse(readFileSync('docker-compose.selfhost.yml', 'utf8'));
  const config = stageCompose(original, 'sha256:fixture', 'synthetic-jwt');
  assert.deepEqual(Object.keys(config.services).sort(), ['backend', 'office-preview', 'plantuml', 'postgres', 'redis']);
  assert.ok(Object.values(stageImages).every((image) => /@sha256:[a-f0-9]{64}$/.test(image)));
  assert.ok(Object.values(config.networks).every((network) => network.internal === true));
  assert.ok(Object.values(config.services).every((service) => service.ports === undefined && service.restart === 'no'));
  for (const service of ['office-preview', 'plantuml']) {
    for (const field of ['command', 'entrypoint', 'read_only', 'tmpfs', 'cap_drop', 'security_opt', 'mem_limit', 'pids_limit', 'cpus', 'configs'])
      assert.deepEqual(config.services[service][field], original.services[service][field]);
  }
  assert.equal(config.services.backend.environment.S3_BUCKET, '');
  assert.equal(config.services.backend.environment.REDIS_URL, 'redis://redis:6379/0');
  assert.equal(config.services.backend.image, 'sha256:fixture');
  assert.ok(original.services.backend.ports);
});
