import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import { resolve } from 'node:path';

// The driver records the outer preparation process separately. Never copy
// installer messages, mirror URLs, cache paths or command lines to its log.
const installer = { launch: 'not-started', exitCode: null, signal: null, firstError: null };
const result = { revision: null, installer, readable: 'not-run', executable: 'not-run', version: 'not-run' };
const systemCodes = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'ENOSPC', 'EROFS', 'EIO', 'EMFILE', 'EEXIST',
  'EAGAIN', 'ENOMEM', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN',
]);
const systemError = code => systemCodes.has(code) ? { category: 'system', code } : { category: 'unknown' };

function classify(line) {
  const message = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (/^(?:Error: )?(?:ERROR: )?(?:Playwright does not support (?:installing )?ffmpeg|ffmpeg is not supported on)\b/i.test(message))
    return { category: 'unsupported-platform' };
  const http = /^(?:Error: )?Download failed: server returned code ([45]\d\d)\b/i.exec(message);
  if (http) return { category: 'http', status: Number(http[1]) };
  if (/^(?:Error: )?Download failed: (?:size|checksum) mismatch/i.test(message))
    return { category: 'integrity' };
  const system = /^Error: (?:(?:getaddrinfo|connect|read|write|spawn) )?([A-Z][A-Z_]+)\b/.exec(message);
  if (system && systemCodes.has(system[1])) return systemError(system[1]);
  if (/^(?:Error: )?(?:Download failed|Failed to download|Request to .* timed out)/i.test(message))
    return { category: 'download' };
  if (/^error:/i.test(message)) return { category: 'unknown' };
  return null;
}

// Drain both streams even after the first error. Limit retained text without
// imposing a maxBuffer failure on verbose CLI output.
function observe(stream) {
  let prefix = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    if (installer.firstError) return;
    const lines = chunk.split(/[\r\n]/);
    for (let i = 0; i < lines.length; i++) {
      prefix += lines[i].slice(0, 1024 - prefix.length);
      if (i === lines.length - 1) break;
      installer.firstError ??= classify(prefix);
      prefix = '';
    }
  });
  stream.on('end', () => { installer.firstError ??= classify(prefix); });
}

async function install(cli) {
  const child = spawn(process.execPath, [cli, 'install', 'ffmpeg'], { stdio: ['ignore', 'pipe', 'pipe'] });
  observe(child.stdout);
  observe(child.stderr);
  child.once('spawn', () => { installer.launch = 'started'; });
  child.once('error', error => {
    if (installer.launch !== 'started') installer.launch = 'failed';
    installer.firstError ??= systemError(error.code);
  });
  await new Promise(resolveClose => child.once('close', (code, signal) => {
    // A failed spawn can emit close with a negative errno, not a CLI exit.
    if (installer.launch === 'started') {
      installer.exitCode = code;
      if (signal) installer.signal = Object.hasOwn(osConstants.signals, signal) ? signal : 'unknown';
    }
    resolveClose();
  }));
  if (installer.exitCode !== 0 || installer.signal) throw new Error();
}

let stage = 'registry';
try {
  const candidate = createRequire(resolve('package.json'));
  const cli = candidate.resolve('@playwright/test/cli');
  const playwright = createRequire(createRequire(cli).resolve('playwright/package.json'));
  const { registry } = playwright('playwright-core/lib/server/registry/index');
  const encoder = registry.findExecutable('ffmpeg');
  const file = encoder.executablePath();
  if (!file || typeof encoder.revision !== 'string' || !/^\d+$/.test(encoder.revision)) throw new Error();
  result.revision = encoder.revision;
  stage = 'install';
  await install(cli);
  stage = 'readable';
  accessSync(file, constants.R_OK);
  result.readable = 'passed';
  stage = 'executable';
  accessSync(file, constants.X_OK);
  result.executable = 'passed';
  stage = 'version';
  const probe = spawnSync(file, ['-version'], { stdio: 'ignore' });
  if (probe.status !== 0) throw probe.error ?? new Error();
  result.version = 'passed';
} catch (error) {
  result.failure = stage;
  if (stage === 'install') {
    if (installer.launch === 'not-started') installer.launch = 'failed';
    installer.firstError ??= systemError(error?.code);
  } else {
    if (stage !== 'registry') result[stage] = 'failed';
    if (systemCodes.has(error?.code)) result.code = error.code;
  }
  process.exitCode = 1;
}
console.log(JSON.stringify(result));
