// logcat -v year and dumpsys activity exit-info both use the device's local
// calendar. Validate and compare fixed-width values, never the host clock.
export function deviceTime(value) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(value)) return;
  const iso = value.replace(' ', 'T') + 'Z';
  const date = new Date(iso);
  if (Number.isFinite(date.getTime()) && date.toISOString() === iso) return value;
}

export function matchExit(history, { app, pid, uid, start, end }, diagnostic = {}) {
  const reject = result => { diagnostic.result = result; };
  if (typeof history !== 'string') return reject('history-unavailable');
  if (!history) return reject('history-empty');
  if (!history.endsWith('\n')) return reject('history-incomplete');
  const entries = history.split(/^[ \t]*ApplicationExitInfo #\d+:[ \t]*$/m).slice(1);
  let result, outside = false;
  for (const entry of entries) {
    const fields = entry.match(/^\s*timestamp=(.{23}) pid=(\d+) realUid=(\d+) [^\n]*\n\s*process=(\S+) reason=(\d+) /);
    if (!fields) return reject('history-incomplete');
    const [, time, id, realUid, name, reason] = fields;
    if (id !== String(pid) || realUid !== uid || name !== app) continue;
    if (!deviceTime(time)) return reject('history-time-invalid');
    if (!/\bstate=(?:empty|\d+ bytes) trace=\S+\n/.test(entry)) return reject('history-incomplete');
    if (time < start || time > end) { outside = true; continue; }
    if (result) return reject('history-ambiguous');
    result = { historyDeviceTime: time, exitReasonCode: Number(reason) };
  }
  return result ?? reject(outside ? 'history-outside-window' : 'history-unmatched');
}

// Only closed sets of class and method names can cross the report boundary.
// A message, file name, or nested JS stack can contain arbitrary user data.
const exceptions = new Set([
  'java.lang.RuntimeException', 'java.lang.IllegalStateException', 'java.lang.IllegalArgumentException',
  'java.lang.NullPointerException', 'java.lang.ClassNotFoundException', 'java.lang.SecurityException',
  'java.lang.NoClassDefFoundError', 'java.lang.ExceptionInInitializerError', 'java.lang.UnsatisfiedLinkError',
  'java.lang.NoSuchMethodError', 'java.lang.OutOfMemoryError', 'java.lang.StackOverflowError',
  'java.io.IOException', 'android.content.res.Resources$NotFoundException', 'android.view.InflateException',
  'com.facebook.react.common.JavascriptException', 'com.facebook.jni.CppException',
  'com.facebook.soloader.SoLoaderDSONotFoundError',
]);

const causePrefix = 'Caused by: ';
const exceptionType = text => text.split(':', 1)[0];
const elidedFrames = /^\s+\.\.\. [1-9]\d* more$/;

// Classify only a rejected row. Its text and any partially parsed stack stay private.
function rejectedFrameKind(row) {
  if (elidedFrames.test(row)) return 'elision-position';
  const line = row.trimStart();
  if (line.startsWith('...')) return 'elision-shape';
  if (/^(?:at(?:\s|$)|[\w.$<>]+\()/.test(line)) return 'frame-shape';
  return 'other-continuation';
}

// Describe the first unmet check without treating message text as a cause.
function indentedCauseMismatch(row, hasFrame) {
  if (!hasFrame) return 'no-outer-frame';
  const line = row.trimStart();
  if (line === row || !line.startsWith(causePrefix)) return 'prefix-mismatch';
  if (!exceptions.has(exceptionType(line.slice(causePrefix.length)))) return 'type-mismatch';
}

export function crashSummary(log, { app, pid, start, end }, diagnostic = {}) {
  const reject = result => { diagnostic.result = result; return 'unknown'; };
  const banner = '--------- beginning of crash\n';
  if (typeof log !== 'string') return reject('log-unavailable');
  if (!log || log === banner) {
    diagnostic.candidateBlocks = 0;
    return reject('no-records');
  }
  // Long format preserves entry boundaries, including the terminating blank
  // line. RuntimeInit can split a single throwable over several records.
  if (!log.endsWith('\n\n')) return reject('incomplete-block');
  let device, tid, last, failure;
  let count = 0;
  const rows = [];
  for (const block of log.split(/(?=^\[ )/m)) {
    if (block === banner) continue;
    const header = block.match(/^\[ (.{23}) +(\d+): *(\d+) ([A-Z]\/[^\s\]]+) *\]\n/);
    if (!header) return reject(failure ?? 'invalid-header');
    if (!block.endsWith('\n\n')) return reject(failure ?? 'incomplete-block');
    const [, time, id, thread, source] = header;
    if (!deviceTime(time)) return reject(failure ?? 'invalid-time');
    // Count complete target headers across the entire buffer, even after a
    // rejection. Never publish a partial count or parse further payloads.
    if (source !== 'E/AndroidRuntime') { failure ??= 'source-mismatch'; continue; }
    if (id !== String(pid)) { failure ??= 'pid-mismatch'; continue; }
    if (time >= start && time <= end) count++;
    if (failure) continue;
    // Older PID owners can precede this crash. Once a record is accepted,
    // never silently discard a continuation falling outside this lifetime.
    if (time < start && !last) continue;
    if (time < start || time > end) { failure = 'outside-window'; continue; }
    if (last && time < last) { failure = 'out-of-order'; continue; }
    if (last && tid !== thread) { failure = 'thread-mismatch'; continue; }
    device ??= time;
    last = time;
    tid = thread;
    for (const row of block.slice(header[0].length).trimEnd().split('\n')) {
      if (rows.length >= 1024) { failure = 'row-limit'; break; }
      rows.push(row);
    }
  }
  diagnostic.candidateBlocks = count;
  if (failure) return reject(failure);
  if (!count) return reject('outside-window');
  if (!rows[0]?.startsWith('FATAL EXCEPTION: ')) return reject('missing-fatal');
  if (!rows[1]) return reject('incomplete-block');
  if (rows[1] !== 'Process: ' + app + ', PID: ' + pid) return reject('process-mismatch');

  let exceptionClass, causeClass, applicationFrame, hasFrame = false;
  for (const row of rows.slice(2)) {
    if (row.startsWith('FATAL EXCEPTION: ')) return reject('multiple-fatals');
    if (!exceptionClass || row.startsWith(causePrefix)) {
      if (exceptionClass && !hasFrame) return reject('incomplete-block');
      const type = exceptionType(exceptionClass ? row.slice(causePrefix.length) : row);
      if (!exceptions.has(type)) return reject('type-not-allowed');
      if (exceptionClass) causeClass = type;
      else exceptionClass = type;
      hasFrame = false;
      continue;
    }
    if (causeClass && elidedFrames.test(row)) {
      hasFrame = true;
      continue;
    }
    const frame = row.match(/^\s+at ([\w.$<>]+)\([^()\n]*\)$/)?.[1];
    if (!frame) {
      diagnostic.frameKind = rejectedFrameKind(row);
      diagnostic.inCauseChain = causeClass !== undefined;
      if (diagnostic.frameKind === 'other-continuation' && !diagnostic.inCauseChain) {
        const mismatch = indentedCauseMismatch(row, hasFrame);
        diagnostic.looksLikeIndentedCause = mismatch === undefined;
        if (mismatch !== undefined) diagnostic.indentedCauseMismatch = mismatch;
      }
      return reject('invalid-frame');
    }
    hasFrame = true;
    if (!applicationFrame && frame.startsWith(app + '.')) {
      const symbol = frame.slice(app.length + 1);
      applicationFrame = /^(MainApplication|MainActivity)\.(onCreate|onStart|onResume|attachBaseContext|<init>|<clinit>)$/.test(symbol)
        ? symbol : 'unknown';
    }
  }
  if (!hasFrame) return reject('incomplete-block');
  diagnostic.result = 'parsed';
  return { deviceTime: device, exceptionClass, causeClass: causeClass ?? 'unknown', applicationFrame: applicationFrame ?? 'unknown' };
}
