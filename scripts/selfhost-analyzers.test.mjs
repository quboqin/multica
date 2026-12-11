import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const compose = parse(read('docker-compose.selfhost.yml'));
const build = parse(read('docker-compose.selfhost.build.yml'));
const release = parse(read('.github/workflows/release.yml'));

test('selfhost analysis dependencies use private credential-free bounded image services', () => {
  for (const name of ['mermaid', 'plantuml']) {
    const service = compose.services[name];
    assert.ok(service.image.endsWith(':${MULTICA_IMAGE_TAG:-latest}'));
    assert.equal(service.read_only, true);
    assert.equal(service.user, '1000:1000');
    assert.equal(service.mem_limit, '512m');
    assert.equal(service.memswap_limit, service.mem_limit);
    assert.equal(service.cpus, 1);
    assert.ok(service.pids_limit > 0);
    assert.deepEqual(service.cap_drop, ['ALL']);
    assert.deepEqual(service.security_opt, ['no-new-privileges:true']);
    for (const field of ['ports', 'volumes', 'configs', 'env_file', 'privileged', 'network_mode']) assert.equal(service[field], undefined);
    assert.deepEqual(Object.keys(service.environment ?? {}), name === 'plantuml' ? ['PLANTUML_SECURITY_PROFILE'] : []);
    assert.deepEqual(service.networks, [name]);
    assert.equal(compose.networks[name].internal, true);
    assert.equal(compose.services.backend.depends_on[name].condition, 'service_healthy');
    assert.ok(compose.services.backend.networks.includes(name));
    const url = name === 'mermaid' ? 'MERMAID_ANALYSIS_URL' : 'PLANTUML_URL';
    assert.equal(compose.services.backend.environment[url], `http://${name}:8080`);
    assert.ok(service.healthcheck.test.length);
    if (name === 'plantuml') assert.ok(service.tmpfs.some(mount => mount.startsWith('/tmp/jetty:') && mount.includes('size=1m')));
    assert.ok(read(build.services[name].build.dockerfile).includes('@sha256:'));
  }
});

test('both model images are required before release completion and matrix merges cannot cancel each other', () => {
  const job = release.jobs['docker-analyzers-build'];
  assert.equal(job.needs, 'verify');
  assert.deepEqual(job.strategy.matrix.image.toSorted(), ['mermaid', 'plantuml']);
  assert.deepEqual(job.strategy.matrix.platform.toSorted(), ['linux/amd64', 'linux/arm64']);
  assert.equal(job['continue-on-error'], undefined);
  assert.ok(job.steps.find(s => s.uses?.startsWith('docker/build-push-action')).with.file.includes('matrix.image'));
  const merge = release.jobs['docker-analyzers-merge'];
  assert.ok(merge.needs.includes('docker-analyzers-build'));
  assert.ok(merge.concurrency.group.includes('matrix.image'));
  assert.ok(release.jobs['release-complete'].needs.includes('docker-analyzers-merge'));
  for (const name of ['mermaid', 'plantuml']) {
    assert.ok(release.jobs['release-complete'].steps.some(s => s.run?.includes(`multica-${name}`)));
  }
  const plant = read(build.services.plantuml.build.dockerfile);
  const mermaid = read(build.services.mermaid.build.dockerfile);
  assert.match(plant, /COPY docker\/plantuml-model\/.*\/source\//);
  assert.match(mermaid, /package-mermaid-runtime\.mjs/);
  assert.match(mermaid, /COPY LICENSE NOTICE/);
});
