#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { diagnose, redact, runCommand, stopService, summarizeTests } from './native-desktop-diagnostic.mjs';
import { observeAndroidLaunch } from './android-launch.mjs';
import { adbListener, requireOwnedAdb } from './android-adb-ready.mjs';
import { observeBuild } from './native-build-progress.mjs';

export const maestroRelease = { version: '2.13.0', url: 'https://github.com/mobile-dev-inc/Maestro/releases/download/cli-2.13.0/maestro.zip', sha256: 'ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff' };
export function verifyDownload(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== maestroRelease.sha256) throw new Error('Maestro release checksum mismatch');
}
export function selectSimulator(runtimes, types) {
  const runtime = runtimes.filter((r) => r.isAvailable && r.identifier.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0];
  const type = types.find((t) => t.productFamily === 'iPhone' &&
    (!t.minRuntimeVersionString || runtime?.version.localeCompare(t.minRuntimeVersionString, undefined, { numeric: true }) >= 0) &&
    (!t.maxRuntimeVersionString || runtime?.version.localeCompare(t.maxRuntimeVersionString, undefined, { numeric: true }) <= 0));
  if (!runtime || !type) throw new Error('No compatible installed iPhone simulator runtime/device type');
  return { runtime: runtime.identifier, deviceType: type.identifier, version: runtime.version };
}
export function mobilePlan(platform, host) {
  if ((platform !== 'android' || host !== 'linux') && (platform !== 'ios' || host !== 'darwin')) throw new Error('Native platform does not match the standard runner');
  return { platform, appId: 'ai.multica.mobile.documenttest', api: 'http://127.0.0.1:18124', androidImage: 'system-images;android-36;google_apis;x86_64', serial: 'emulator-5580' };
}
function visuals(from, to, manifest = []) {
  if (!existsSync(from)) return manifest;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const file = join(from, entry.name);
    if (entry.isDirectory()) visuals(file, join(to, entry.name), manifest);
    else if (/\.(png|mp4)$/.test(entry.name)) {
      mkdirSync(to, { recursive: true }); copyFileSync(file, join(to, entry.name));
      manifest.push({ name: entry.name, bytes: statSync(file).size, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') });
    }
  }
  return manifest;
}

export function prepareExpoState(privateDir) {
  const directory = join(privateDir, 'expo-state');
  mkdirSync(directory, { recursive: true });
  // Expo reads this shell-only override before dotenv; never share the runner's auth cache.
  return { __UNSAFE_EXPO_HOME_DIRECTORY: directory };
}

export function mobileOutput(privateDir) {
  const output = join(privateDir, 'mobile');
  mkdirSync(output);
  return { NATIVE_MOBILE_OUTPUT: output, PLAYWRIGHT_JSON_OUTPUT_NAME: join(privateDir, 'native-tests.json') };
}

export function readMobileReceipt(directory) {
  const file = join(directory, 'cleanup.json');
  if (!existsSync(file)) return { fixture: 'unconfirmed' };
  let receipt;
  try { receipt = JSON.parse(readFileSync(file, 'utf8')); }
  catch { return { fixture: 'unconfirmed', invalid: true }; }
  const { cleaned, controls } = receipt ?? {};
  const { exit, closed, timedOut, writeError } = controls ?? {};
  return {
    fixture: cleaned === true ? 'removed' : 'unconfirmed',
    maestro: {
      pid: Number.isSafeInteger(controls?.pid) ? controls.pid : null,
      descendants: 'unconfirmed',
      terminationRequested: timedOut === true, closed: closed === true,
      exitCode: Number.isInteger(exit?.code) ? exit.code : null,
      signal: /^SIG[A-Z]+$/.test(exit?.signal) ? exit.signal : null,
      writeError: writeError && /^[A-Z0-9_]{1,32}$/.test(writeError.code) ? writeError.code : undefined,
    },
  };
}

const androidAvd = 'multica-document-test';
const knownAbi = value => ['x86_64', 'x86', 'armeabi-v7a', 'arm64-v8a'].includes(value) ? value : 'unknown';

export async function buildAndroidRelease({ plan, android, adb, env, receipt, checkOwner, capture, run }) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.DIAGNOSTIC_MOBILE_PLATFORM !== 'android' || env.NATIVE_DOCUMENT_TEST !== '1' ||
      env.APP_ENV !== 'development' || env.EXPO_PUBLIC_API_URL !== 'http://127.0.0.1:18124' ||
      plan.platform !== 'android' || plan.serial !== 'emulator-5580' || !plan.androidImage.endsWith(';x86_64'))
    throw new Error('Expected the isolated Android document emulator');
  const verify = phase => {
    const check = receipt[phase] = { owned: false, avdMatched: false, abi: 'unknown' };
    checkOwner();
    check.owned = true;
    const query = (...args) => {
      try { return capture(adb, ['-s', plan.serial, ...args]); }
      catch { throw new Error('Android emulator identity unavailable'); }
    };
    check.avdMatched = query('emu', 'avd', 'name').split(/\r?\n/)[0] === androidAvd;
    if (!check.avdMatched) throw new Error('Unexpected Android virtual device');
    check.abi = knownAbi(query('shell', 'getprop', 'ro.product.cpu.abi'));
    if (check.abi !== 'x86_64') throw new Error('Unknown or mismatched Android emulator ABI');
  };
  verify('beforeBuild');
  // Limit this invocation only. Do not edit generated projects or Gradle defaults.
  const args = ['assembleRelease', '--no-daemon', '--max-workers=2', '--console=plain', '--info', '-PreactNativeArchitectures=x86_64'];
  receipt.args = args;
  await run('android-release', './gradlew', args, { cwd: android, timeoutMs: 1800000 });
  const apk = join(android, 'app/build/outputs/apk/release/app-release.apk');
  const listing = capture('unzip', ['-Z1', apk, 'lib/*/*.so']);
  receipt.apkAbis = [...new Set(Array.from(listing.matchAll(/^lib\/([^/\r\n]+)\/[^/\r\n]+\.so\r?$/gm), m => knownAbi(m[1])))];
  if (receipt.apkAbis.length !== 1 || receipt.apkAbis[0] !== 'x86_64') throw new Error('Unexpected Android APK native libraries');
  verify('beforeInstall');
  return apk;
}

async function runMobile({ candidate, privateDir, reportDir, report, env, step }) {
  const plan = mobilePlan(env.DIAGNOSTIC_MOBILE_PLATFORM, process.platform);
  const capture = (file, args) => execFileSync(file, args, { cwd: candidate, env: nativeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();
  const nativeEnv = { ...env, ...prepareExpoState(privateDir), EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1', NATIVE_DOCUMENT_TEST: '1',
    APP_ENV: 'development', EXPO_PUBLIC_API_URL: plan.api, EXPO_APPLE_TEAM_ID: '',
    MAESTRO_CLI_NO_ANALYTICS: 'true', MAESTRO_DISABLE_UPDATE_CHECK: 'true', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true',
    ANDROID_AVD_HOME: join(privateDir, 'avd'), GRADLE_OPTS: '-Dorg.gradle.jvmargs=-Xmx2048m -Dorg.gradle.workers.max=2' };
  const run = async (name, file, args, options = {}) => {
    if (!['android-release', 'ios-release', 'ios-ready'].includes(name)) return step(name, file, args, { env: nativeEnv, ...options });
    const observation = observeBuild(options.cwd ?? candidate, (event) => appendFileSync(join(reportDir, 'public', 'build-progress.jsonl'), JSON.stringify({ stage: name, ...event }) + '\n'));
    try { return await step(name, file, args, { env: nativeEnv, ...options, onOutput: observation.output, onEvent: observation.event }); }
    finally { await observation.close(); }
  };
  const mobile = join(candidate, 'apps/mobile');
  const outputs = mobileOutput(privateDir);
  const controls = outputs.NATIVE_MOBILE_OUTPUT;
  let emulator, simulator, adbServer;
  const result = report.mobile = { ...plan, cases: [], cleanup: [] };
  try {
    await run('java-version', 'java', ['-version']);
    result.maestro = maestroRelease;
    const response = await fetch(maestroRelease.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Maestro download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer()); verifyDownload(bytes);
    const zip = join(privateDir, 'maestro.zip'); writeFileSync(zip, bytes);
    await run('maestro-unpack', 'unzip', ['-q', zip, '-d', join(privateDir, 'tools')]);
    const maestro = join(privateDir, 'tools/maestro/bin/maestro');
    await run('maestro-version', maestro, ['--version']);
    let device;
    if (plan.platform === 'android') {
      if (!env.ANDROID_HOME) throw new Error('ANDROID_HOME SDK capability is missing');
      const sdk = env.ANDROID_HOME, sdkmanager = join(sdk, 'cmdline-tools/latest/bin/sdkmanager');
      const adb = join(sdk, 'platform-tools/adb');
      result.sdk = capture(sdkmanager, ['--list_installed']);
      await run('android-image', sdkmanager, ['platform-tools', 'emulator', plan.androidImage]);
      await run('android-emulator-version', join(sdk, 'emulator/emulator'), ['-version']);
      await run('android-acceleration', join(sdk, 'emulator/emulator'), ['-accel-check']);
      mkdirSync(nativeEnv.ANDROID_AVD_HOME);
      await run('android-avd', join(sdk, 'cmdline-tools/latest/bin/avdmanager'), ['create', 'avd', '--name', androidAvd, '--package', plan.androidImage, '--device', 'pixel_6']);
      // Share the original device connection budget across both readiness checks and wait-for-device.
      const deviceDeadline = performance.now() + 180000;
      const before = adbListener();
      const receipt = result.adb = { before, ownership: 'unconfirmed', terminationRequested: false, checks: [], events: [] };
      if (before !== 'absent') throw new Error(`ADB listener unavailable: ${before}`);
      adbServer = await runCommand(adb, ['nodaemon', 'server'], { cwd: candidate, env: nativeEnv,
        log: join(privateDir, 'adb.log'), background: true,
        onEvent: ({ event, at, elapsedMs, code, signal }) => receipt.events.push({ event, at, elapsedMs, code, signal }) });
      await requireOwnedAdb(adbServer.child, receipt, deviceDeadline);
      receipt.ownership = 'driver';
      emulator = await runCommand(join(sdk, 'emulator/emulator'), ['-avd', androidAvd, '-port', '5580', '-no-window', '-no-audio', '-no-snapshot', '-gpu', 'swiftshader', '-memory', '2048'], { cwd: candidate, env: nativeEnv, log: join(privateDir, 'emulator.log'), background: true });
      device = plan.serial;
      await requireOwnedAdb(adbServer.child, receipt, deviceDeadline);
      const timeoutMs = Math.floor(deviceDeadline - performance.now());
      if (timeoutMs <= 0) throw new Error('ADB device deadline exceeded');
      await run('android-device', adb, ['-s', device, 'wait-for-device'], { timeoutMs });
      const deadline = Date.now() + 180000;
      while (capture(adb, ['-s', device, 'shell', 'getprop', 'sys.boot_completed']) !== '1') {
        if (Date.now() > deadline || emulator.child.exitCode !== null) throw new Error('Owned Android emulator did not boot');
        await new Promise((done) => setTimeout(done, 1000));
      }
      result.device = { serial: device, fingerprint: capture(adb, ['-s', device, 'shell', 'getprop', 'ro.build.fingerprint']) };
      await run('android-loopback', adb, ['-s', device, 'reverse', 'tcp:18124', 'tcp:18124']);
      await run('android-prebuild', 'pnpm', ['exec', 'expo', 'prebuild', '-p', 'android', '--no-install'], { cwd: mobile });
      result.release = { descendants: 'unconfirmed' };
      const apk = await buildAndroidRelease({
        plan, android: join(mobile, 'android'), adb, env: nativeEnv, receipt: result.release, capture, run,
        checkOwner() {
          if ([adbServer.child, emulator.child].some(child => !child.pid || child.exitCode !== null || child.signalCode !== null) ||
              adbListener(adbServer.child.pid) !== 'owned') throw new Error('Android emulator or ADB ownership lost');
        },
      });
      result.binarySHA256 = createHash('sha256').update(readFileSync(apk)).digest('hex');
      await run('android-install', adb, ['-s', device, 'install', apk]);
    } else {
      result.xcode = capture('xcodebuild', ['-version']);
      result.sdk = capture('xcodebuild', ['-showsdks']);
      const inventory = JSON.parse(capture('xcrun', ['simctl', 'list', '-j']));
      result.simulatorSelection = selectSimulator(inventory.runtimes, inventory.devicetypes);
      simulator = capture('xcrun', ['simctl', 'create', `Multica-documents-${process.pid}`, result.simulatorSelection.deviceType, result.simulatorSelection.runtime]);
      device = simulator;
      await run('ios-boot', 'xcrun', ['simctl', 'boot', simulator]);
      await run('ios-ready', 'xcrun', ['simctl', 'bootstatus', simulator, '-b'], { timeoutMs: 180000 });
      result.device = { udid: simulator, runtime: result.simulatorSelection.runtime };
      await run('ios-release', 'bash', ['scripts/ios-run.sh', '--configuration', 'Release', '--no-bundler', '--device', simulator], { cwd: mobile, timeoutMs: 1800000 });
      const app = capture('xcrun', ['simctl', 'get_app_container', simulator, plan.appId, 'app']);
      const executable = capture('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', join(app, 'Info.plist')]);
      result.binarySHA256 = createHash('sha256').update(readFileSync(join(app, executable))).digest('hex');
    }
    const require = createRequire(join(candidate, 'package.json'));
    const testEnv = { ...nativeEnv, ...outputs, NATIVE_MAESTRO_BIN: maestro, NATIVE_MOBILE_DEVICE: device };
    let finish;
    if (plan.platform === 'android') {
      try {
        const directory = join(controls, 'android-launch');
        mkdirSync(directory, { mode: 0o700 });
        finish = observeAndroidLaunch(join(env.ANDROID_HOME, 'platform-tools/adb'), device, directory);
        testEnv.NATIVE_ANDROID_LAUNCH_DIRECTORY = directory;
      } catch { result.launch = { unavailable: true }; }
    }
    try {
      await run('native-controls', process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.mobile.config.ts', '--reporter=line,json'], { env: testEnv, timeoutMs: 720000 });
    } finally {
      if (finish) result.launch = await finish().catch(() => ({ unavailable: true }));
      const control = report.stages.find(stage => stage.name === 'native-controls');
      result.control = control ? { pid: control.pid, terminationRequested: control.timedOut,
        exit: control.exit, closed: control.closed } : { unconfirmed: true };
      result.receipt = readMobileReceipt(controls);
      if (existsSync(outputs.PLAYWRIGHT_JSON_OUTPUT_NAME)) try {
        result.tests = summarizeTests(JSON.parse(readFileSync(outputs.PLAYWRIGHT_JSON_OUTPUT_NAME, 'utf8')));
      } catch { result.resultError = 'Invalid or interrupted Playwright JSON'; }
    }
    if (result.receipt.fixture !== 'removed' || !result.receipt.maestro?.closed || result.receipt.maestro.exitCode !== 0)
      throw new Error('Mobile fixture or Maestro completion unconfirmed');
    if (!result.tests) throw new Error('Missing native test results');
    if (result.tests.tests.length !== 1 || result.tests.stats.expected !== 1 || result.tests.stats.unexpected || result.tests.stats.flaky || result.tests.stats.skipped) throw new Error('Native test execution was incomplete');
    result.cases = ['ordinary-native-edit', 'structured-readonly', 'structured-edit-deeplink', 'future-readonly', 'future-edit-deeplink', 'generic-issue-edit-guard'];
    const evidence = visuals(join(controls, 'maestro-results'), join(reportDir, 'public/mobile-visuals'));
    if (evidence.filter((item) => item.name.endsWith('.png') && item.bytes > 0).length < 5 || !evidence.some((item) => item.name.endsWith('.mp4') && item.bytes > 0)) throw new Error('Native screenshots or completed recording missing');
    result.visuals = evidence;
  } finally {
    let cleanupError;
    const clean = async (name, fn) => {
      try { await fn(); result.cleanup.push({ name, ok: true }); }
      catch (error) { cleanupError ??= error; result.cleanup.push({ name, ok: false, code: error.code ?? 'FAILED' }); }
    };
    if (simulator) {
      await clean('simulator-shutdown', () => run('ios-shutdown', 'xcrun', ['simctl', 'shutdown', simulator]));
      await clean('simulator-delete', () => run('ios-delete', 'xcrun', ['simctl', 'delete', simulator]));
    }
    if (emulator) await clean('emulator-stop', () => stopService(emulator, result.emulator = {}));
    if (adbServer) await clean('adb-stop', async () => {
      result.adb.stopStartedAt = new Date().toISOString();
      await stopService(adbServer, result.adb);
      result.adb.afterStop = adbListener();
      if (result.adb.afterStop !== 'absent') throw new Error('ADB port release unconfirmed');
    });
    await clean('evidence', () => {
      result.visuals ??= visuals(join(controls, 'maestro-results'), join(reportDir, 'public/mobile-visuals'));
      for (const [name, folder] of [['emulator', privateDir], ['maestro', controls]]) {
        const file = join(folder, `${name}.log`);
        if (existsSync(file)) writeFileSync(join(reportDir, 'public', `${name}.log`), redact(readFileSync(file, 'utf8')));
      }
    });
    if (cleanupError) report.cleanupError = 'Mobile cleanup incomplete';
  }
}
export const mobileWorkload = { scope: 'Native Android/iOS document controls; no Stage, S3, or permission-race acceptance', specs: ['e2e/mobile/documents.yaml'], run: runMobile };
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [candidate, report] = process.argv.slice(2);
  if (!candidate || !report) throw new Error('Usage: native-mobile-diagnostic.mjs <candidate> <new-report-directory>');
  diagnose(candidate, report, process.env, mobileWorkload).then((result) => { console.log(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode; })
    .catch((error) => { console.error(redact(error.message)); process.exitCode = 1; });
}
