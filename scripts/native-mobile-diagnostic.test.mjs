import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse, parseAllDocuments } from 'yaml';
import { maestroRelease, mobilePlan, selectSimulator, verifyDownload } from './native-mobile-diagnostic.mjs';
const require = createRequire(import.meta.url);
const { validateNativeTestEnvironment } = require('../apps/mobile/plugins/withNativeDocumentTest.js');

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
