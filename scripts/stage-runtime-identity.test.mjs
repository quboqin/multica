import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { localNextIdentity, nextIdentityCommand } from './stage-runtime-identity.mjs';

test('Next identity binds actual artifact bytes and candidate, excluding mutable cache', t => {
  const root = mkdtempSync(join(tmpdir(), 'next-identity-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
  put('multica-build.json', JSON.stringify({ commit: 'a'.repeat(40) }));
  for (const path of ['apps/web/server.js', 'apps/web/.next/server/page.js', 'apps/web/.next/static/chunk.js', 'apps/web/.next/BUILD_ID']) put(path, 'original');
  const first = localNextIdentity(root); assert.equal(first.files, 5);
  const child = spawnSync(process.execPath, ['-e', nextIdentityCommand.replace("'/app'", JSON.stringify(root))], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), first);
  put('apps/web/.next/cache/random', 'cache'); assert.deepEqual(localNextIdentity(root), first);
  put('apps/web/.next/static/chunk.js', 'different'); assert.notEqual(localNextIdentity(root).sha256, first.sha256);
  put('multica-build.json', JSON.stringify({ commit: 'branch' })); assert.throws(() => localNextIdentity(root), /full candidate/);
  put('multica-build.json', JSON.stringify({ commit: 'a'.repeat(40) }));
  symlinkSync('/etc/passwd', join(root, 'apps/web/.next/server/escape')); assert.throws(() => localNextIdentity(root), /Unexpected link/);
});
