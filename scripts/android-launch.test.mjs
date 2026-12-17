import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { launchTimeline, loginMarkers, observeAndroidLaunch } from './android-launch.mjs';

const app = 'ai.multica.mobile.documenttest';
const start = 'Launch app "' + app + '" with clear state RUNNING';
const end = start.replace('RUNNING', 'COMPLETED');
const tap = 'Tap on id: auth-email ';
const focus = name => 'mCurrentFocus=Window{123 u0 ' + name + '/.MainActivity}';
const resumed = 'I/wm_resume_activity(  412): [0,123,500,' + app + '/.MainActivity]';
const created = '2026-11-07 08:09:10.100   412   412 I am_proc_start: [0,216,10047,' + app + ',activity,private]';
function launched() {
  const t = launchTimeline();
  t.device(resumed);
  t.command(start);
  t.device(created);
  t.device('I/wm_create_activity(123): [0,123,500,' + app + '/.MainActivity,secret]');
  t.command(end);
  t.command(tap + 'RUNNING');
  return t;
}

test('no observed resume and launcher window do not imply a crash', async () => {
  const t = launched();
  t.command('CommandFailed: Element not found: Id matching regex: auth-email');
  await t.snapshot(async cmd => {
    assert.equal(cmd, 'dumpsys');
    return focus('com.android.launcher3');
  });
  assert.equal(t.report.state, 'no-resume-observed');
  assert.equal(t.report.activity, '.MainActivity');
  assert.equal(t.report.window, 'launcher');
  assert.equal(t.report.launch, 'COMPLETED');
  assert.equal(t.report.lookup, 'FAILED');
  assert.doesNotMatch(JSON.stringify(t.report), /secret|private/);
});

for (const [id, reason] of [[216, 'crash'], [217, 'unknown']]) {
  test('resumed then exited, match crash to target PID only: ' + reason, async () => {
    const t = launched();
    t.device(resumed);
    t.device('I/am_crash(321): [0,' + id + ',' + app + ',private]');
    t.device('2026-11-07 08:09:10.700   321   321 I am_proc_died: [0,216,' + app + ',12,7]');
    t.device('I/wm_set_resumed_activity(321): [0,org.private/.MainActivity,top]');
    t.command(tap + 'FAILED');
    const history = 'ApplicationExitInfo #1:\n' +
      '  timestamp=2026-11-07 08:09:10.690 pid=216 realUid=10047 packageUid=10047 definingUid=10047 user=0\n' +
      '  process=' + app + ' reason=6 (private) subreason=0 (UNKNOWN) status=0\n' +
      '  importance=100 pss=0 rss=0 description=private state=empty trace=null\n';
    await t.snapshot(async (command, kind) => {
      if (kind === 'window') return focus('org.private');
      if (command === 'logcat') return '';
      return history.replace('#1', '#0').replace('pid=216', 'pid=999').replace('reason=6', 'reason=1') + history;
    });
    assert.equal(t.report.state, 'resumed-then-exited');
    assert.equal(t.report.events.find(e => e.kind === 'process-exit').reason, reason);
    assert.equal(t.report.events.find(e => e.kind === 'process-exit').exitReasonCode, id === 217 ? 6 : undefined);
    assert.equal(t.report.markers, undefined);
    assert.doesNotMatch(JSON.stringify(t.report), /private/);
  });
}

test('only inspect first failed target window, omit inputs, tree and unapproved IDs', async () => {
  const t = launched();
  t.device(resumed);
  t.command(tap + 'FAILED');
  t.command(tap + 'COMPLETED');
  t.device('I/am_proc_died(321): [0,216,' + app + ',12,7]');
  const xml = '<hierarchy><node package="' + app + '" resource-id="auth-email" text="private" visible-to-user="false"/>' +
    '<node package="' + app + '" resource-id="auth-send-code"/><node package="other" resource-id="auth-code"/></hierarchy>';
  await t.snapshot(async cmd => cmd === 'dumpsys' ? focus(app) : xml);
  assert.equal(t.report.state, 'foreground');
  assert.equal(t.report.lookup, 'FAILED');
  assert.deepEqual(t.report.markers, { status: 'sampled', sendCode: true, code: false,
    email: true, resourceId: 'auth-email', visible: 'false', bounds: 'unknown' });
  assert.doesNotMatch(JSON.stringify(t.report), /private|hierarchy|process-exit/);
  assert.deepEqual(loginMarkers('partial'), { status: 'unknown' });
  assert.equal(loginMarkers(xml.replace('auth-email', 'secret')).email, false);
});

test('success cuts off before inputs, makes no device queries and preserves unknowns', async () => {
  const t = launched();
  t.command(tap + 'COMPLETED');
  t.command('Input private RUNNING');
  await t.snapshot(() => assert.fail('no queries on success'));
  assert.equal(t.report.lookup, 'COMPLETED');
  assert.equal(t.report.events.at(-1).kind, 'auth-email');
  const failed = launchTimeline();
  failed.command(tap + 'FAILED');
  await failed.snapshot(async () => undefined);
  assert.equal(failed.report.state, 'unknown');
  assert.equal(failed.report.launch, 'unknown');
});

test('watcher and owned logcat close even when the first lookup never arrives', async t => {
  const root = mkdtempSync(join(tmpdir(), 'android-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adb = join(root, 'adb');
  writeFileSync(adb, '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 });
  const close = observeAndroidLaunch(adb, 'synthetic', root);
  const result = await close();
  assert.equal(result.lookup, 'unknown');
  assert.equal(result.stopRequested, true);
  assert.equal(result.stream.closed, true);
  assert.equal(result.stream.signal, 'SIGKILL');
  assert.deepEqual(result.streamExit, { code: null, signal: 'SIGKILL' });
});

test('missing event collector cannot turn a failed command into success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'android-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const close = observeAndroidLaunch(join(dir, 'missing'), 'synthetic', dir);
  writeFileSync(join(dir, 'maestro.log'), [start, end, tap + 'FAILED', 'private', ''].join('\n'));
  const result = await close();
  assert.equal(result.lookup, 'FAILED');
  assert.equal(result.streamIncomplete, true);
  assert.equal(result.queryIncomplete, true);
  assert.equal(result.stream.closed, true);
  assert.equal(result.state, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /private|missing|ENOENT/);
});

test('collect window on first error before controller exit and end the stream once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'android-first-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adb = join(dir, 'adb');
  writeFileSync(adb, [
    '#!/bin/sh', 'case "$*" in',
    '  *logcat*) exec sleep 60 ;;',
    '  *dumpsys*) echo "' + focus(app) + '" ;;',
    '  *uiautomator*) echo \'<hierarchy><node package="' + app + '" resource-id="auth-send-code" text="private"/></hierarchy>\'',
    '    ;;',
    '  *) exit 1 ;;', 'esac',
  ].join('\n'), { mode: 0o700 });
  const observed = Promise.withResolvers();
  const close = observeAndroidLaunch(adb, 'synthetic', dir, async (file, args, opts) => {
    const response = await promisify(execFile)(file, args, opts);
    if (args.includes('uiautomator')) observed.resolve();
    return response;
  });
  const timer = setTimeout(() => observed.reject(new Error('No first-error query')), 5000);
  let result;
  try {
    writeFileSync(join(dir, 'maestro.log'), [start, end, tap + 'FAILED', tap + 'COMPLETED', ''].join('\n'));
    await observed.promise;
  } finally {
    clearTimeout(timer);
    result = await close();
  }
  assert.equal(result.stream.closed, true);
  assert.equal(result.lookup, 'FAILED');
  assert.equal(result.state, 'foreground');
  assert.equal(result.markers.email, false);
  assert.equal(result.markers.sendCode, true);
  assert.doesNotMatch(JSON.stringify(result), /private|hierarchy/);
});
