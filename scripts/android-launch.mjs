import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, readSync, watch } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { crashSummary, deviceTime, matchExit } from './android-crash.mjs';

const app = 'ai.multica.mobile.documenttest';
const tags = ['am_proc_start', 'am_proc_died', 'am_crash', 'am_anr', 'wm_create_activity',
  'wm_new_intent', 'wm_resume_activity', 'wm_set_resumed_activity', 'wm_pause_activity', 'wm_on_resume_called'];
const component = /([\w.]+)\/([.$\w]+)/;
const owner = name => name === app ? 'target' : /\blauncher\w*$/.test(name) ? 'launcher' : 'other';

export function windowOwner(text) {
  const focus = text?.match(/mCurrentFocus=Window\{[^}\n]*?\bu\d+\s+([\w.]+)(?:\/|})/);
  return focus ? owner(focus[1]) : 'unknown';
}

export function loginMarkers(xml) {
  if (!xml?.includes('</hierarchy>')) return { status: 'unknown' };
  const nodes = [...xml.matchAll(/<node\s[^>]+>/g)].map(([node]) => node)
    .filter(node => node.includes('package="' + app + '"'));
  if (!nodes.length) return { status: 'unknown' };
  const id = node => node.match(/resource-id="([^"]*)"/)?.[1];
  const has = name => nodes.find(node => id(node) === name || id(node) === app + ':id/' + name);
  const email = has('auth-email');
  return { status: 'sampled', sendCode: !!has('auth-send-code'), code: !!has('auth-code'),
    email: !!email, resourceId: email ? id(email) : null,
    visible: email?.match(/visible-to-user="(true|false)"/)?.[1] ?? 'unknown',
    bounds: email && /bounds="\[\d+,\d+\]\[\d+,\d+\]"/.test(email) ? 'reported' : 'unknown' };
}

// Report host receipt times for both streams. Only command states and whitelisted
// event fields leave this module. Never expose an ADB error (it can contain stdout).
export function launchTimeline(now = Date.now) {
  const start = now();
  const report = { startedAt: new Date(start).toISOString(), msBasis: 'host-receipt', launch: 'unknown', lookup: 'unknown',
    activity: null, events: [], window: 'unknown' };
  const elapsed = () => now() - start;
  let pid, uid, crash, ambiguous = false, armed = false, resumed = false;
  function event(kind, fields = {}) {
    if (report.events.length < 128) report.events.push({ ms: elapsed(), kind, ...fields });
    else report.truncated = true;
  }
  function device(line) {
    if (!armed || report.lookup !== 'unknown') return;
    const match = line.match(/\b(am_\w+|wm_\w+)\s*(?:\(\s*\d+\))?\s*:\s*\[(.*)\]\s*$/);
    if (!match || !tags.includes(match[1])) return;
    const [, tag, data] = match;
    const fields = data.split(',');
    if (tag.startsWith('am_')) {
      if (!/^[1-9]\d{0,6}$/.test(fields[1])) return;
      const id = Number(fields[1]);
      if (id === pid && tag === 'am_proc_start') ambiguous = true;
      if (fields[tag === 'am_proc_start' ? 3 : 2] !== app) return;
      const time = deviceTime(line.slice(0, 23)) ?? 'unknown';
      if (tag === 'am_proc_start') {
        if (pid) ambiguous = true;
        pid = id;
        uid = fields[2];
        crash = undefined;
        event('process-start', { pid, deviceTime: time });
      } else if (id === pid && !ambiguous) {
        if (tag === 'am_proc_died') event('process-exit', { pid, reason: crash ?? 'unknown', deviceTime: time });
        else crash = tag === 'am_crash' ? 'crash' : 'anr';
      }
      return;
    }
    const target = data.match(component);
    if (!target) return;
    const who = owner(target[1]);
    const activity = who === 'target' && ['.MainActivity', app + '.MainActivity'].includes(target[2])
      ? target[2] : undefined;
    if (activity) report.activity ??= activity;
    if (tag === 'wm_create_activity' || tag === 'wm_new_intent') {
      if (who === 'target') event('resolved', { activity });
    } else {
      const pause = tag === 'wm_pause_activity';
      if (who === 'target' && !pause) resumed = true;
      event(pause ? 'pause' : 'resumed', { owner: who, activity });
    }
  }
  function command(line) {
    if (report.lookup !== 'unknown') return;
    const status = line.match(/\b(RUNNING|COMPLETED|FAILED)\s*$/)?.[1];
    if (status && line.includes('Launch app "' + app + '"')) {
      armed = true;
      if (status !== 'RUNNING') report.launch = status;
      event('launch', { status });
    } else if (status && /\bTap\b.*\bauth-email\b/i.test(line)) {
      event('auth-email', { status });
      if (status !== 'RUNNING') report.lookup = status;
    } else if (/Element not found: Id matching regex: auth-email\b/.test(line)) {
      report.lookup = 'FAILED';
      event('auth-email', { status: 'FAILED' });
    }
  }
  async function snapshot(query) {
    if (report.lookup !== 'FAILED') return;
    report.window = windowOwner(await query('dumpsys', 'window', 'displays'));
    event('window', { owner: report.window });
    if (report.window === 'target') {
      report.markers = loginMarkers(await query('uiautomator', 'dump', '/dev/tty'));
    }
    report.crash = 'unknown';
    const diagnostic = { candidateBlocks: 'unknown' };
    report.crashDiagnostic = diagnostic;
    const born = report.events.find(e => e.kind === 'process-start');
    const exits = report.events.filter(e => e.kind === 'process-exit');
    const exited = !ambiguous && exits.length === 1 ? exits[0] : undefined;
    if (report.truncated || report.streamIncomplete) diagnostic.result = 'launch-incomplete';
    else if (ambiguous || exits.length > 1) diagnostic.result = 'launch-ambiguous';
    else if (!exited) diagnostic.result = 'no-exit';
    else if (report.window === 'target') diagnostic.result = 'target-foreground';
    else if (!deviceTime(born?.deviceTime) || !deviceTime(exited.deviceTime) || born.deviceTime >= exited.deviceTime)
      diagnostic.result = 'launch-time-invalid';
    else {
      const instance = { app, pid, uid, start: born.deviceTime, end: exited.deviceTime };
      // Keep both reads inside the original post-failure query budget.
      const [history, log] = await Promise.all([
        query('dumpsys', 'activity', 'exit-info', app),
        query('logcat', '-b', 'crash', '-d', '--pid=' + pid, '-v', 'long', '-v', 'year', 'AndroidRuntime:E', '*:S'),
      ]);
      const match = matchExit(history, instance, diagnostic);
      if (match && exited.reason !== 'unknown' && match.exitReasonCode !== (exited.reason === 'crash' ? 4 : 6)) {
        diagnostic.result = 'exit-reason-mismatch';
      } else if (match) {
        Object.assign(exited, match);
        if (match.exitReasonCode === 4) {
          report.crash = crashSummary(log, { ...instance, end: match.historyDeviceTime }, diagnostic);
        } else diagnostic.result = 'not-crash';
      }
    }
    report.state = report.window === 'target' ? 'foreground' :
      resumed && exited ? 'resumed-then-exited' : resumed ? 'resumed-window-lost-or-unknown' :
      report.streamIncomplete || report.truncated || report.window === 'unknown' || !report.events.some(e => e.pid || e.activity)
        ? 'unknown' : 'no-resume-observed';
  }
  return { report, device, command, snapshot };
}

export function observeAndroidLaunch(adb, serial, directory, execute = promisify(execFile)) {
  const timeline = launchTimeline();
  const { report } = timeline;
  const args = ['-s', serial];
  const child = spawn(adb, [...args, 'logcat', '-T', '1', '-b', 'events', '-v', 'threadtime', '-v', 'year',
    ...tags.map(tag => tag + ':I'), '*:S'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => {
    child.on('error', () => { report.streamIncomplete = true; });
    child.once('exit', (code, signal) => { report.streamExit = { code, signal }; });
    child.once('close', (code, signal) => {
      if (!report.stopRequested) report.streamIncomplete = true;
      report.stream = { pid: child.pid, code, signal, closed: true };
      resolve();
    });
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('error', () => { report.streamIncomplete = true; });
  lines.on('line', line => timeline.device(line));
  let watcher, sample, offset = 0, tail = '';
  function stop() {
    watcher?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null && !report.stopRequested) {
      report.stopRequested = true;
      child.kill('SIGKILL');
    }
  }
  async function query(...command) {
    try {
      // A forced PTY lets uiautomator write to /dev/tty without a dump on the device.
      const transport = command[0] === 'uiautomator' ? ['shell', '-tt'] : ['exec-out'];
      const { stdout } = await execute(adb, [...args, ...transport, ...command],
        { timeout: 3500, killSignal: 'SIGKILL', maxBuffer: 2 ** 20 });
      return stdout;
    } catch { report.queryIncomplete = true; }
  }
  function drain() {
    if (sample) return;
    let fd;
    try {
      fd = openSync(join(directory, 'maestro.log'), 'r');
      const buf = Buffer.alloc(8192);
      for (let n; (n = readSync(fd, buf, 0, buf.length, offset)) > 0;) {
        offset += n;
        const rows = (tail + buf.toString('utf8', 0, n)).split('\n');
        tail = rows.pop().slice(-1024);
        for (const row of rows) {
          timeline.command(row);
          if (report.lookup === 'unknown') continue;
          stop();
          sample = timeline.snapshot(query).catch(() => { report.queryIncomplete = true; });
          return;
        }
      }
    } catch (error) { if (error.code !== 'ENOENT') report.logIncomplete = true; }
    finally { if (fd !== undefined) try { closeSync(fd); } catch { report.logIncomplete = true; } }
  }
  try {
    watcher = watch(directory, drain);
    watcher.on('error', () => { report.logIncomplete = true; });
  } catch { report.logIncomplete = true; }
  return async () => {
    try { drain(); } finally { stop(); }
    await Promise.all([closed, sample]);
    return report;
  };
}
