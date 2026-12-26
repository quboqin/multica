import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// Dependencies are supplied inside the container too; no repository mounts or credentials.
export function nextRuntimeIdentity(root, fs, crypto, path) {
  const build = JSON.parse(fs.readFileSync(path.join(root, 'multica-build.json'), 'utf8'));
  if (!/^[a-f0-9]{40}$/.test(build.commit)) throw new Error('Next build identity lacks a full candidate SHA');
  const hash = crypto.createHash('sha256');
  let files = 0;
  function visit(relative) {
    const absolute = path.join(root, relative);
    const stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute).sort()) visit(`${relative}/${name}`);
    } else if (stat.isFile()) {
      hash.update(relative); hash.update('\0'); hash.update(fs.readFileSync(absolute)); hash.update('\0'); files++;
    } else throw new Error('Unexpected link or special file in Next runtime tree');
  }
  for (const entry of ['multica-build.json', 'apps/web/server.js', 'apps/web/.next/server', 'apps/web/.next/static', 'apps/web/.next/BUILD_ID']) visit(entry);
  return { commit: build.commit, sha256: hash.digest('hex'), files,
    scope: 'Next server entry, compiled server/static files and BUILD_ID; excludes node_modules and mutable caches' };
}

export const nextIdentityCommand = `console.log(JSON.stringify((${nextRuntimeIdentity.toString()})('/app', require('node:fs'), require('node:crypto'), require('node:path'))))`;
export const localNextIdentity = root => nextRuntimeIdentity(root, { readFileSync, readdirSync, lstatSync }, { createHash }, { join });
