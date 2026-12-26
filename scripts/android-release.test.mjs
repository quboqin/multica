import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMilestone } from './native-build-progress.mjs';
import { mobilePlan, buildAndroidRelease } from './native-mobile-diagnostic.mjs';

function fixture({ abi = 'x86_64', avd = 'multica-document-test\nOK', apk = 'lib/x86_64/libappmodules.so', env = {} } = {}) {
  const calls = [];
  const receipt = {};
  const options = {
    plan: mobilePlan('android', 'linux'), android: '/candidate/apps/mobile/android', adb: '/sdk/adb', receipt,
    env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', DIAGNOSTIC_MOBILE_PLATFORM: 'android',
      NATIVE_DOCUMENT_TEST: '1', APP_ENV: 'development', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:18124', ...env },
    checkOwner() { calls.push('owned'); },
    capture(file, args) {
      calls.push([file, ...args]);
      if (file === 'unzip') return apk;
      if (args.at(-1) === 'name') return avd;
      return abi;
    },
    async run(stage, file, args, { cwd, timeoutMs }) { calls.push({ stage, file, args, cwd, timeoutMs }); },
  };
  return { calls, options, receipt };
}

test('only the managed Android emulator release receives the measured architecture override', async () => {
  const { options, calls, receipt } = fixture();
  const before = { ...options.env };
  const path = await buildAndroidRelease(options);
  assert.equal(path, '/candidate/apps/mobile/android/app/build/outputs/apk/release/app-release.apk');
  assert.deepEqual(calls, [
    'owned', ['/sdk/adb', '-s', 'emulator-5580', 'emu', 'avd', 'name'],
    ['/sdk/adb', '-s', 'emulator-5580', 'shell', 'getprop', 'ro.product.cpu.abi'],
    {stage: 'android-release', file: './gradlew', cwd: options.android, timeoutMs: 1800000,
      args:['assembleRelease', '--no-daemon', '--max-workers=2', '--console=plain', '--info', '-PreactNativeArchitectures=x86_64']},
    ['unzip', '-Z1', path, 'lib/*/*.so'], 'owned',
    ['/sdk/adb', '-s', 'emulator-5580', 'emu', 'avd', 'name'],
    ['/sdk/adb', '-s', 'emulator-5580', 'shell', 'getprop', 'ro.product.cpu.abi'],
  ]);
  assert.deepEqual(receipt.apkAbis, ['x86_64']);
  assert.deepEqual(options.env, before);
});

test('unknown device, different ABI, unowned emulator or another build never starts Gradle', async () => {
  for (const input of [{abi: ''}, {abi: 'x86'}, {abi: 'arm64-v8a'}, {abi: 'x86_64,arm64-v8a'}, {abi: 'PRIVATE'},
    {avd: 'PRIVATE\nOK'}, {env:{NATIVE_DOCUMENT_TEST: '0'}}, {env:{APP_ENV: 'production'}},
    {env:{DIAGNOSTIC_MOBILE_PLATFORM: 'ios'}}, {env:{RUNNER_ENVIRONMENT: 'self-hosted'}}]) {
    const {options, calls, receipt} = fixture(input);
    await assert.rejects(buildAndroidRelease(options));
    assert.ok(!calls.some(call => call.stage));
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
  }
  const {options, calls} = fixture();
  options.checkOwner = () => { throw new Error('unowned'); };
  await assert.rejects(buildAndroidRelease(options), /unowned/);
  assert.deepEqual(calls, []);
});

test('missing, foreign or mixed native libraries cannot authorize installation', async () => {
  for (const apk of ['assets/lib/x86_64/private.so', 'lib/arm64-v8a/libfoo.so', 'lib/x86_64/libfoo.so\nlib/PRIVATE/libbar.so']) {
    const {options, receipt} = fixture({apk});
    await assert.rejects(buildAndroidRelease(options), /APK/);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|libfoo/);
  }
  const { options } = fixture();
  let checks = 0;
  options.checkOwner = () => { if (++checks === 2) throw new Error('lost device'); };
  await assert.rejects(buildAndroidRelease(options), /lost device/);
});

test('an unavailable probe, a changed device and a failed build stop at their own phase', async () => {
  const missing = fixture();
  missing.options.capture = () => { throw new Error('PRIVATE'); };
  await assert.rejects(buildAndroidRelease(missing.options), /identity unavailable/);
  assert.equal(missing.receipt.args, undefined);
  const changed = fixture();
  const capture = changed.options.capture;
  changed.options.capture = (file, args) => changed.receipt.beforeInstall && args.at(-1) === 'ro.product.cpu.abi'
    ? 'arm64-v8a' : capture(file, args);
  await assert.rejects(buildAndroidRelease(changed.options), /ABI/);
  assert.equal(changed.receipt.beforeBuild.abi, 'x86_64');
  assert.equal(changed.receipt.beforeInstall.abi, 'arm64-v8a');
  const failed = fixture();
  failed.options.run = async () => { throw new Error('build timeout'); };
  await assert.rejects(buildAndroidRelease(failed.options), /build timeout/);
  assert.equal(failed.receipt.apkAbis, undefined);
  assert.equal(failed.receipt.beforeInstall, undefined);
});

test('Gradle plans, task starts and explicit outcomes are separate observations', () => {
  const task = ':app:buildCMakeRelWithDebInfo[x86_64]';
  assert.equal(buildMilestone('Tasks to be executed: [task ' + task + ']'), null);
  assert.equal(buildMilestone(task + ' (Thread[Execution worker,5,main]) started.').task, task);
  assert.equal(buildMilestone('> Task ' + task).outcome, undefined);
  assert.equal(buildMilestone('> Task ' + task + ' FAILED').outcome, 'FAILED');
  assert.equal(buildMilestone('> Task :app:buildCMakeRelease[PRIVATE]').task, undefined);
});
