import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parse, parseAllDocuments } from 'yaml';
import { maestroRelease, mobilePlan, prepareExpoState, selectSimulator, verifyDownload } from './native-mobile-diagnostic.mjs';
const require = createRequire(import.meta.url);
const { validateNativeTestEnvironment } = require('../apps/mobile/plugins/withNativeDocumentTest.js');

test('Android generated HTTP exception explicitly excludes subdomains and all other hosts', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'native-network-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', APP_ENV: 'development', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:18124' };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    const config = require('../apps/mobile/plugins/withNativeDocumentTest.js')({ name: 'fixture', slug: 'fixture' });
    await config.mods.android.dangerous({ ...config, modRequest: { platformProjectRoot: directory } });
    const xml = readFileSync(join(directory, 'app/src/main/res/xml/document_test_network_security.xml'), 'utf8');
    assert.ok(xml.includes('<base-config cleartextTrafficPermitted="false"/>'));
    assert.deepEqual([...xml.matchAll(/<domain\s+([^>]+)>([^<]+)<\/domain>/g)].map((match) => [match[1], match[2]]),
      [['includeSubdomains="false"', '127.0.0.1'], ['includeSubdomains="false"', 'localhost']]);
  } finally {
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('installed Expo devicectl probe can persist in private state without touching runner home', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'native-expo-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mobileRequire = createRequire(resolve('apps/mobile/package.json'));
  const expoRequire = createRequire(mobileRequire.resolve('expo/package.json'));
  const probe = join(dirname(expoRequire.resolve('@expo/cli/package.json')), 'build/src/start/platforms/ios/devicectl.js');
  const script = `require('node:child_process').execSync = () => Buffer.from('fixture version'); require(process.argv[1]).hasDevicectlEverBeenInstalled();`;
  const env = { ...process.env, __UNSAFE_EXPO_HOME_DIRECTORY: join(directory, 'expo-state') };
  assert.throws(() => execFileSync(process.execPath, ['-e', script, probe], { env, stdio: 'pipe' }), /ENOENT/);
  execFileSync(process.execPath, ['-e', script, probe], { env: { ...process.env, ...prepareExpoState(directory) }, stdio: 'pipe' });
  assert.equal(readFileSync(join(directory, 'expo-state/devicectl-exists'), 'utf8'), '1');
});

test('native mobile plans reject browser, wrong OS, and unapproved platform combinations', () => {
  assert.equal(mobilePlan('android', 'linux').api, 'http://127.0.0.1:18124');
  assert.equal(mobilePlan('ios', 'darwin').appId, 'ai.multica.mobile.documenttest');
  for (const pair of [['web','linux'], ['android','darwin'], ['ios','linux'], ['ios','win32']]) assert.throws(() => mobilePlan(...pair));
});
test('test application identity and local HTTP exception cannot enter normal builds', () => {
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', APP_ENV: 'development', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:18124' };
  validateNativeTestEnvironment(env);
  for (const patch of [{ GITHUB_ACTIONS: '' }, { RUNNER_ENVIRONMENT: 'self-hosted' }, { APP_ENV: 'production' }, { EXPO_PUBLIC_API_URL: 'https://api.multica.ai' }]) assert.throws(() => validateNativeTestEnvironment({ ...env, ...patch }));
});
test('simulator selection uses available iOS runtime and a compatible actual device type', () => {
  const runtimes = [{ identifier:'com.apple.CoreSimulator.SimRuntime.iOS-27-0', version:'27.0', isAvailable:true }, { identifier:'com.apple.CoreSimulator.SimRuntime.iOS-28-0', version:'28.0', isAvailable:false }];
  const types = [{ identifier:'future-phone', productFamily:'iPhone', minRuntimeVersionString:'28.0' }, { identifier:'tablet', productFamily:'iPad' }, { identifier:'phone', productFamily:'iPhone', minRuntimeVersionString:'18.0', maxRuntimeVersionString:'27.255.255' }];
  assert.deepEqual(selectSimulator(runtimes, types), { runtime:runtimes[0].identifier, deviceType:'phone', version:'27.0' });
  assert.throws(() => selectSimulator([], types));
  assert.throws(() => selectSimulator(runtimes, types.slice(0,2)));
});
test('tool download rejects any bytes other than the pinned release', () => {
  assert.match(maestroRelease.url, /\/cli-2\.13\.0\/maestro.zip$/);
  assert.throws(() => verifyDownload(Buffer.from('untrusted archive')));
});
test('native mobile flow requires disabled guards, actual write, screenshots, and completed recording', () => {
  const docs = parseAllDocuments(readFileSync('e2e/mobile/documents.yaml','utf8'));
  assert.ok(docs.every((doc) => doc.errors.length === 0));
  assert.equal(docs[0].toJSON().appId, 'ai.multica.mobile.documenttest');
  const flow = docs[1].toJSON();
  assert.ok(flow.some((command) => command.startRecording));
  assert.equal(flow.at(-1), 'stopRecording');
  assert.equal(flow.filter((command) => command.takeScreenshot).length, 5);
  assert.ok(flow.some((command) => command.assertVisible?.id === 'issue-save' && command.assertVisible.enabled === false));
  assert.ok(flow.some((command) => command.assertVisible?.id === 'document-body-input' && command.assertVisible.enabled === false));
  assert.ok(flow.some((command) => command.assertVisible === 'Native updated body'));
});
test('mobile diagnostic is independent, read-only, standard-runner and source/candidate separated', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml','utf8'));
  const job = workflow.jobs['native-mobile-diagnostic'];
  assert.deepEqual(job.permissions, {contents:'read'});
  const runner = (mobile_platform) => Function('inputs', `return (${job['runs-on'].slice(3,-2)});`)({mobile_platform});
  assert.equal(runner('ios'), 'macos-latest'); assert.equal(runner('android'), 'ubuntu-latest');
  assert.equal(runner('self-hosted'), 'ubuntu-latest');
  const checkouts=job.steps.filter((step)=>step.uses?.startsWith('actions/checkout@'));
  assert.deepEqual(checkouts.map((step)=>step.with.ref), ['${{ github.workflow_sha }}','${{ inputs.target_sha }}']);
  assert.ok(checkouts.every((step)=>step.with['persist-credentials']===false));
  assert.equal(job['continue-on-error'],undefined);
  assert.ok(job.steps.every((step)=>step['continue-on-error']===undefined));
  assert.equal(job.steps.find((step)=>step.uses?.startsWith('actions/upload-artifact@')).with.path,'mobile-report/public/');
});
