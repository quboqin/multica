import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Match the desktop driver's candidate cwd, Node, user and browser cache.
// Installer output can contain absolute paths and authenticated mirror URLs.
const result = { revision: null, readable: false, executable: false };
let stage = 'registry';
try {
  const candidate = createRequire(resolve('package.json'));
  const cli = candidate.resolve('@playwright/test/cli');
  const playwright = createRequire(createRequire(cli).resolve('playwright/package.json'));
  const { registry } = playwright('playwright-core/lib/server/registry/index');
  const encoder = registry.findExecutable('ffmpeg');
  const file = encoder.executablePath();
  if (!file || !/^\d+$/.test(encoder.revision)) throw new Error();
  result.revision = encoder.revision;

  stage = 'install';
  const install = spawnSync(process.execPath, [cli, 'install', 'ffmpeg'], { stdio: 'ignore' });
  if (install.status !== 0) throw install.error ?? new Error();
  stage = 'access';
  accessSync(file, constants.R_OK);
  result.readable = true;
  accessSync(file, constants.X_OK);
  stage = 'execute';
  const probe = spawnSync(file, ['-version'], { stdio: 'ignore' });
  if (probe.status !== 0) throw probe.error ?? new Error();
  result.executable = true;
} catch (error) {
  result.failure = ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC'].includes(error.code) ? error.code : stage;
  process.exitCode = 1;
}
console.log(JSON.stringify(result));
