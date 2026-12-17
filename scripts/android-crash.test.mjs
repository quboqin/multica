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

async function capture({ dump = history(), buffer = fatal, reuse, missingTime, truncate, lookup = 'FAILED', anr } = {}) {
  let host = 0;
  const t = launchTimeline(() => host++);
  const line = (ms, tag, fields) => t.device((missingTime ? '' : stamp(ms) + ' ') +
    '  412   412 I ' + tag + ': [0,216,' + fields + ']');
  t.command('Launch app "' + app + '" RUNNING');
  line(200, 'am_proc_start', '10047,' + app + ',activity,PRIVATE');
  t.command('Tap on id: auth-email RUNNING');
  if (anr) line(600, 'am_anr', app + ',PRIVATE');
  line(700, 'am_proc_died', app + ',12,7');
  if (reuse) line(800, 'am_proc_start', '10047,' + reuse + ',activity,PRIVATE');
  if (truncate) for (let n = 0; n < 130; n++) line(730, 'wm_pause_activity', app + '/.MainActivity');
  t.command('Tap on id: auth-email ' + lookup);
  await t.snapshot(async (...args) => {
    if (args[1] === 'window') return 'mCurrentFocus=Window{123 u0 other/.PRIVATE}';
    if (args[0] === 'dumpsys') {
      assert.deepEqual(args, ['dumpsys', 'activity', 'exit-info', app]);
      return dump ?? undefined;
    }
    assert.ok(args.includes('--pid=216') && args.includes('crash') && args.includes('AndroidRuntime:E'));
    return buffer ?? undefined;
  });
  assert.doesNotMatch(JSON.stringify(t.report), /PRIVATE|Bearer|@|\.kt|\.java:|java.lang.System|ActivityThread|10047|10048|realUid/);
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
  assert.deepEqual(r.crashDiagnostic, { result: 'parsed', candidateBlocks: 1 });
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
  assert.deepEqual((await capture({ buffer })).crashDiagnostic, { result: 'parsed', candidateBlocks: 2 });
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
  assert.equal(t.report.crashDiagnostic, undefined);
  assert.doesNotMatch(JSON.stringify(t.report), /PRIVATE|process-exit/);
});

async function rejected(options, result, candidateBlocks = 'unknown', detail = {}) {
  const r = await capture(options);
  assert.equal(r.crash, 'unknown');
  assert.deepEqual(r.crashDiagnostic, { result, candidateBlocks, ...detail });
}

test('no count without a single launch and matching exit, even with a valid fatal', async () => {
  await rejected({ reuse: app }, 'launch-ambiguous');
  await rejected({ reuse: 'other' }, 'launch-ambiguous');
  await rejected({ truncate: true }, 'launch-incomplete');
  await rejected({ missingTime: true }, 'launch-time-invalid');
  await rejected({ dump: null }, 'history-unavailable');
  await rejected({ dump: '' }, 'history-empty');
  await rejected({ dump: history().slice(0, -3) }, 'history-incomplete');
  await rejected({ dump: history().replace('2026-11', '2026-13') }, 'history-time-invalid');
  await rejected({ dump: history() + history(688) }, 'history-ambiguous');
  await rejected({ dump: history(699, 'other') }, 'history-unmatched');
  await rejected({ dump: history().replace('realUid=10047', 'realUid=10048') }, 'history-unmatched');
  await rejected({ dump: history(100) }, 'history-outside-window');
  await rejected({ anr: true }, 'exit-reason-mismatch');
  await rejected({ dump: history().replace('reason=4', 'reason=6') }, 'not-crash');
});

test('failed collection, empty buffer and uncountable boundaries remain distinct', async () => {
  await rejected({ buffer: null }, 'log-unavailable');
  for (const buffer of ['', '--------- beginning of crash\n']) await rejected({ buffer }, 'no-records', 0);
  await rejected({ buffer: fatal.slice(0, -1) }, 'incomplete-block');
  await rejected({ buffer: 'PRIVATE\n\n' }, 'invalid-header');
  await rejected({ buffer: fatal.replace(stamp(540), '2026-13-07 08:09:10.540') }, 'invalid-time');
  await rejected({ buffer: fatal.replace('E/AndroidRuntime', 'E/PRIVATE') }, 'source-mismatch', 0);
  await rejected({ buffer: fatal.replace(header(), header(540, 217)) }, 'pid-mismatch', 0);
  await rejected({ buffer: fatal.replace(app, 'PRIVATE') }, 'process-mismatch', 1);
});

test('only target PID blocks inside birth through matched history are candidates', async () => {
  for (const ms of [200, 699]) {
    const r = await capture({ buffer: fatal.replace(header(), header(ms)) });
    assert.deepEqual(r.crashDiagnostic, { result: 'parsed', candidateBlocks: 1 });
    assert.equal(r.crash.deviceTime, stamp(ms));
  }
  for (const ms of [199, 700]) await rejected({ buffer: fatal.replace(header(), header(ms)) }, 'outside-window', 0);
  const continuation = h => fatal.replace('Caused by:', '\n' + h + 'Caused by:');
  await rejected({ buffer: continuation(header(700)) }, 'outside-window', 1);
  await rejected({ buffer: continuation(header(539)) }, 'out-of-order', 2);
  await rejected({ buffer: continuation(header(542).replace('225', '226')) }, 'thread-mismatch', 2);
  await rejected({ buffer: fatal + fatal }, 'multiple-fatals', 2);
});

test('keep the first failed check, count later candidates, and never echo untrusted data', async () => {
  const foreign = fatal.replace(header(), header(540, 217));
  await rejected({ buffer: foreign + fatal + fatal }, 'pid-mismatch', 2);
  await rejected({ buffer: foreign + fatal.replace(stamp(540), '2026-13-07 08:09:10.540') }, 'pid-mismatch');
  await rejected({ buffer: fatal + fatal.slice(0, -1) }, 'incomplete-block');
  await rejected({ buffer: fatal.replace('FATAL EXCEPTION:', 'PRIVATE') }, 'missing-fatal', 1);
  await rejected({ buffer: fatal.replace('RuntimeException', 'PRIVATE') }, 'type-not-allowed', 1);
  await rejected({ buffer: fatal.replace('UnsatisfiedLinkError', 'PRIVATE') }, 'type-not-allowed', 1);
  await rejected({ buffer: fatal.split('\tat java.lang.System')[0] + '\n' }, 'incomplete-block', 1);
  await rejected({ buffer: fatal.replace('at java.lang.System', 'PRIVATE') }, 'invalid-frame', 1,
    { frameKind: 'frame-shape', inCauseChain: true });
  await rejected({ buffer: fatal.trimEnd() + '\n' + 'PRIVATE\n'.repeat(1024) + '\n' }, 'row-limit', 1);
});

const outer = fatal.slice(0, fatal.indexOf('Caused by: '));
const nested = fatal.slice(0, fatal.lastIndexOf('\tat '));

test('valid frames and cause elisions publish no frame rejection details', async () => {
  for (const buffer of [outer + '\n', fatal, nested + '\t... 2 more\n\n']) {
    const r = await capture({ buffer });
    assert.deepEqual(r.crashDiagnostic, { result: 'parsed', candidateBlocks: 1 });
    assert.equal(r.crash.exceptionClass, 'java.lang.RuntimeException');
    assert.equal(r.crash.causeClass, buffer.startsWith(nested) ? 'java.lang.UnsatisfiedLinkError' : 'unknown');
    assert.equal(r.crash.applicationFrame, 'MainApplication.onCreate');
  }
});

test('invalid frames disclose only a fixed shape and the cause context at the first rejection', async () => {
  for (const [row, frameKind] of [
    ['at PRIVATE.method(PRIVATE.java:1)', 'frame-shape'],
    ['\tat PRIVATE-name.method(Native Method)', 'frame-shape'],
    ['\tat PRIVATE.method((PRIVATE)', 'frame-shape'],
    ['\t... 0 more', 'elision-shape'],
    ['... 2 more', 'elision-shape'],
    ['\t... 2 more PRIVATE', 'elision-shape'],
  ]) {
    for (const prefix of [outer, nested]) {
      await rejected({ buffer: prefix + row + '\n\n' }, 'invalid-frame', 1,
        { frameKind, inCauseChain: prefix === nested });
    }
  }
  await rejected({ buffer: outer + '\t... 2 more\n' + fatal.slice(outer.length) }, 'invalid-frame', 1,
    { frameKind: 'elision-position', inCauseChain: false });
  await rejected({ buffer: nested + '\n' + header(545) + 'PRIVATE\n\tat PRIVATE\n\n' }, 'invalid-frame', 2,
    { frameKind: 'other-continuation', inCauseChain: true });
});

const chain = fatal.slice(outer.length);
const ordinary = '\tattempted Bearer PRIVATE user@example.test\n';
const noFrame = outer.slice(0, outer.indexOf('\tat '));

test('a rejected outer continuation reports only the first unmet indented cause check', async () => {
  const unlisted = '\t' + chain.replace('IllegalStateException', 'PRIVATE');
  for (const [buffer, indentedCauseMismatch, blocks = 1] of [
    [noFrame + '\t' + chain, 'no-outer-frame'],
    [noFrame + ordinary + '\n', 'no-outer-frame'],
    [noFrame + unlisted, 'no-outer-frame'],
    [outer + ordinary + '\n', 'prefix-mismatch'],
    [outer + ordinary + '\t' + chain, 'prefix-mismatch'],
    [outer + '\tSuppressed: PRIVATE\n' + chain, 'prefix-mismatch'],
    [outer + '\t' + chain.replace('by: ', 'by:'), 'prefix-mismatch'],
    [outer + unlisted, 'type-mismatch'],
    [outer + '  Caused by:  java.lang.RuntimeException\n\n', 'type-mismatch'],
    [outer + '\n' + header(545) + unlisted, 'type-mismatch', 2],
  ]) {
    await rejected({ buffer }, 'invalid-frame', blocks,
      { frameKind: 'other-continuation', inCauseChain: false, looksLikeIndentedCause: false, indentedCauseMismatch });
  }
});

test('only the first rejected outer continuation can resemble an indented cause header', async () => {
  for (const buffer of [
    outer + '\t' + chain,
    outer + '  Caused by: java.lang.IllegalStateException\n\n',
    // Message text can imitate a header even without a following stack.
    outer + '  Caused by: java.io.IOException: PRIVATE\n\n',
  ]) {
    await rejected({ buffer }, 'invalid-frame', 1,
      { frameKind: 'other-continuation', inCauseChain: false, looksLikeIndentedCause: true });
  }
  for (const suffix of [ordinary + '\n', '\t' + chain]) {
    await rejected({ buffer: nested + suffix }, 'invalid-frame', 1,
      { frameKind: 'other-continuation', inCauseChain: true });
  }
  await rejected({ buffer: fatal.trimEnd() + '\n\t' + chain }, 'invalid-frame', 1,
    { frameKind: 'other-continuation', inCauseChain: true });
  await rejected({ buffer: noFrame + chain }, 'incomplete-block', 1);
});
