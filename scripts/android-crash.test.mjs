import assert from 'node:assert/strict';
import test from 'node:test';
import { launchTimeline } from './android-launch.mjs';

const app = 'ai.multica.mobile.documenttest';
const stamp = ms => '2026-11-07 08:09:10.' + ms;
const history = (ms = 699, name = app, id = 216) =>
  '  ApplicationExitInfo #0:\n' +
  '    timestamp=' + stamp(ms) + ' pid=' + id + ' realUid=10047 packageUid=10047 definingUid=10047 user=0\n' +
  '    process=' + name + ' reason=4 (APP CRASH) subreason=0 (UNKNOWN) status=0\n' +
  '    importance=100 pss=0 rss=0 description=PRIVATE state=empty trace=null\n';
const header = (ms = 540, pid = 216) => '[ ' + stamp(ms) + '   ' + pid + ':  225 E/AndroidRuntime ]\n';
const fatal = header() + 'FATAL EXCEPTION: PRIVATE\nProcess: ' + app + ', PID: 216\n' +
  'java.lang.RuntimeException: PRIVATE user@example.test\n' +
  '\tat android.app.ActivityThread.handleBindApplication(ActivityThread.java:123)\n' +
  '\tat ' + app + '.MainApplication.onCreate(PRIVATE.kt:32)\n' +
  'Caused by: java.lang.IllegalStateException: Bearer PRIVATE\n' +
  '\tat ' + app + '.MainActivity.onCreate(MainActivity.kt:57)\n' +
  'Caused by: java.lang.UnsatisfiedLinkError: PRIVATE\n\tat java.lang.System.loadLibrary(System.java:55)\n\n';

async function capture({ dump = history(), buffer = fatal, reuse, missingTime, truncate, lookup = 'FAILED' } = {}) {
  let host = 0;
  const t = launchTimeline(() => host++);
  const line = (ms, tag, fields) => t.device((missingTime ? '' : stamp(ms) + ' ') +
    '  412   412 I ' + tag + ': [0,216,' + fields + ']');
  t.command('Launch app "' + app + '" RUNNING');
  line(200, 'am_proc_start', '10047,' + app + ',activity,PRIVATE');
  t.command('Tap on id: auth-email RUNNING');
  line(700, 'am_proc_died', app + ',12,7');
  if (reuse) line(800, 'am_proc_start', '10047,' + reuse + ',activity,PRIVATE');
  if (truncate) for (let n = 0; n < 130; n++) line(730, 'wm_pause_activity', app + '/.MainActivity');
  t.command('Tap on id: auth-email ' + lookup);
  await t.snapshot(async (...args) => {
    if (args[1] === 'window') return 'mCurrentFocus=Window{123 u0 other/.PRIVATE}';
    if (args[0] === 'dumpsys') {
      assert.deepEqual(args, ['dumpsys', 'activity', 'exit-info', app]);
      return dump;
    }
    assert.ok(args.includes('--pid=216') && args.includes('crash') && args.includes('AndroidRuntime:E'));
    return buffer;
  });
  assert.doesNotMatch(JSON.stringify(t.report), /PRIVATE|Bearer|@|\.kt|\.java:|java.lang.System|ActivityThread/);
  return t.report;
}

test('only the current device-time interval joins a unique history entry and nested fatal', async () => {
  const r = await capture({ dump: history(112) + history(), buffer: fatal.replace(stamp(540), stamp(103)) + fatal });
  const exit = r.events.find(e => e.kind === 'process-exit');
  assert.equal(exit.exitReasonCode, 4);
  assert.equal(exit.historyDeviceTime, stamp(699));
  assert.equal(exit.deviceTime, stamp(700));
  assert.equal(r.events.find(e => e.kind === 'process-start').deviceTime, stamp(200));
  assert.equal(r.events.find(e => e.kind === 'auth-email').deviceTime, undefined);
  assert.deepEqual(r.crash, {
    deviceTime: stamp(540), exceptionClass: 'java.lang.RuntimeException',
    causeClass: 'java.lang.UnsatisfiedLinkError', applicationFrame: 'MainApplication.onCreate',
  });
});

test('a PID or package alone, reused PID, ambiguous, partial or untimed history cannot identify an exit', async () => {
  for (const options of [
    { dump: history(100) }, { dump: history(701) }, { dump: history(600, 'other') },
    { dump: history(600, app, 215) }, { dump: history() + history(698) },
    { dump: history().replace('realUid=10047', 'realUid=10048') },
    { dump: history().slice(0, -12) }, { dump: '' }, { missingTime: true },
    { reuse: app }, { reuse: 'other' }, { truncate: true },
  ]) {
    const r = await capture(options);
    assert.equal(r.events.find(e => e.kind === 'process-exit').exitReasonCode, undefined);
    assert.equal(r.crash, 'unknown');
  }
});

test('malformed, unowned, duplicate and incomplete crash records disclose no crash details', async () => {
  for (const buffer of [
    '', fatal.replace('Process: ' + app, 'Process: other'), fatal.replace('PID: 216', 'PID: 217'),
    fatal.replace(header(), header(540, 217)), fatal.replace(header(), header(701)),
    fatal + fatal, fatal.slice(0, -1), fatal.split('System.loadLibrary')[0] + '\n\n',
    fatal.replace('RuntimeException', 'PRIVATEException'), fatal.replace('UnsatisfiedLinkError', 'PRIVATEError'),
  ]) {
    const r = await capture({ buffer });
    assert.equal(r.crash, 'unknown');
    assert.equal(r.events.find(e => e.kind === 'process-exit').exitReasonCode, 4);
  }
});

test('unapproved application symbols are never serialized', async () => {
  const r = await capture({ buffer: fatal.replaceAll('.onCreate(', '.PRIVATE(') });
  assert.equal(r.crash.applicationFrame, 'unknown');
});

test('the crash buffer can span records, but never threads or process lifetimes', async () => {
  const buffer = '--------- beginning of crash\n' +
    fatal.replace('Caused by:', '\n' + header(542) + 'Caused by:');
  assert.equal((await capture({ buffer })).crash.causeClass, 'java.lang.UnsatisfiedLinkError');
  for (const changed of [header(530), header(701), header(542, 218), header(542).replace('225', '226')]) {
    assert.equal((await capture({ buffer: buffer.replace(header(542), changed) })).crash, 'unknown');
  }
  assert.equal((await capture({ dump: history(530), buffer })).crash, 'unknown');
});

test('a successful lookup never consults crash history or publishes an exception', async () => {
  const t = launchTimeline();
  t.command('Launch app "' + app + '" RUNNING');
  t.device(stamp(200) + '  412   412 I am_proc_start: [0,216,10047,' + app + ',activity,PRIVATE]');
  t.command('Tap on id: auth-email COMPLETED');
  t.device(stamp(700) + '  412   412 I am_proc_died: [0,216,' + app + ',12,7]');
  await t.snapshot(() => assert.fail('unexpected device request'));
  assert.equal(t.report.lookup, 'COMPLETED');
  assert.equal(t.report.crash, undefined);
  assert.doesNotMatch(JSON.stringify(t.report), /PRIVATE|process-exit/);
});
