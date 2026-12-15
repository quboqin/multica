// logcat -v year and dumpsys activity exit-info both use the device's local
// calendar. Validate and compare fixed-width values, never the host clock.
export function deviceTime(value) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(value)) return;
  const iso = value.replace(' ', 'T') + 'Z';
  const date = new Date(iso);
  if (Number.isFinite(date.getTime()) && date.toISOString() === iso) return value;
}

export function matchExit(history, { app, pid, uid, start, end }) {
  if (!history?.endsWith('\n')) return;
  const entries = history.split(/^[ \t]*ApplicationExitInfo #\d+:[ \t]*$/m).slice(1);
  let result;
  for (const entry of entries) {
    const fields = entry.match(/^\s*timestamp=(.{23}) pid=(\d+) realUid=(\d+) [^\n]*\n\s*process=(\S+) reason=(\d+) /);
    if (!fields) return;
    const [, time, id, realUid, name, reason] = fields;
    if (id !== String(pid) || realUid !== uid || name !== app) continue;
    if (!deviceTime(time) || !/\bstate=(?:empty|\d+ bytes) trace=\S+\n/.test(entry)) return;
    if (time < start || time > end) continue;
    if (result) return;
    result = { historyDeviceTime: time, exitReasonCode: Number(reason) };
  }
  return result;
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

export function crashSummary(log, { app, pid, start, end }) {
  // Long format preserves entry boundaries, including the terminating blank
  // line. RuntimeInit can split a single throwable over several records.
  if (!log?.endsWith('\n\n')) return 'unknown';
  let device, tid, last;
  const rows = [];
  for (const block of log.split(/(?=^\[ )/m)) {
    if (!block.startsWith('[ ')) {
      if (!/^--------- beginning of crash\n$/.test(block)) return 'unknown';
      continue;
    }
    const header = block.match(/^\[ (.{23}) +(\d+): *(\d+) E\/AndroidRuntime *\]\n/);
    if (!header || !block.endsWith('\n\n')) return 'unknown';
    const [, time, id, thread] = header;
    if (id !== String(pid) || !deviceTime(time)) return 'unknown';
    // Older PID owners can precede this crash. Once a record is accepted,
    // never silently discard a continuation falling outside this lifetime.
    if (time < start && !last) continue;
    if (time > end || (last && (time < last || tid !== thread))) return 'unknown';
    device ??= time;
    last = time;
    tid = thread;
    for (const row of block.slice(header[0].length).trimEnd().split('\n')) {
      if (rows.length >= 1024) return 'unknown';
      rows.push(row);
    }
  }
  if (!rows[0]?.startsWith('FATAL EXCEPTION: ') || rows[1] !== 'Process: ' + app + ', PID: ' + pid) return 'unknown';

  let exceptionClass, causeClass, applicationFrame, hasFrame = false;
  for (const row of rows.slice(2)) {
    if (!exceptionClass || row.startsWith('Caused by: ')) {
      if (exceptionClass && !hasFrame) return 'unknown';
      const type = (exceptionClass ? row.slice('Caused by: '.length) : row).split(':', 1)[0];
      if (!exceptions.has(type)) return 'unknown';
      if (exceptionClass) causeClass = type;
      else exceptionClass = type;
      hasFrame = false;
      continue;
    }
    if (causeClass && /^\s+\.\.\. [1-9]\d* more$/.test(row)) {
      hasFrame = true;
      continue;
    }
    const frame = row.match(/^\s+at ([\w.$<>]+)\([^()\n]*\)$/)?.[1];
    if (!frame) return 'unknown';
    hasFrame = true;
    if (!applicationFrame && frame.startsWith(app + '.')) {
      const symbol = frame.slice(app.length + 1);
      applicationFrame = /^(MainApplication|MainActivity)\.(onCreate|onStart|onResume|attachBaseContext|<init>|<clinit>)$/.test(symbol)
        ? symbol : 'unknown';
    }
  }
  if (!hasFrame) return 'unknown';
  return { deviceTime: device, exceptionClass, causeClass: causeClass ?? 'unknown', applicationFrame: applicationFrame ?? 'unknown' };
}
