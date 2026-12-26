import { readFileSync, statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';

export function nativeHostResources(directory, platform = process.platform) {
  const result = { at: new Date().toISOString(), totalBytes: totalmem(), freeBytes: freemem(), cgroup: { status: 'not-applicable' } };
  try {
    const disk = statfsSync(directory);
    result.disk = { totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize };
  } catch { result.disk = { status: 'unavailable' }; }
  if (platform !== 'linux') return result;
  try {
    const available = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (available) result.availableBytes = Number(available[1]) * 1024;
  } catch { /* Keep free and available memory distinct. */ }
  result.cgroup = { status: 'unavailable' };
  try {
    const membership = readFileSync('/proc/self/cgroup', 'utf8').split('\n');
    const v2 = membership.find(line => line.startsWith('0::'))?.slice(3);
    const v1 = membership.find(line => line.split(':')[1]?.split(',').includes('memory'))?.split(':')[2];
    const version = v2 !== undefined ? 2 : 1;
    const suffix = version === 2 ? v2 : v1;
    if (suffix === undefined || suffix.split('/').includes('..')) return result;
    const base = version === 2 ? '/sys/fs/cgroup' : '/sys/fs/cgroup/memory';
    for (const root of [...new Set([join(base, suffix), base])]) {
      try {
        const read = (name) => readFileSync(join(root, name), 'utf8').trim();
        const limit = read(version === 2 ? 'memory.max' : 'memory.limit_in_bytes');
        const used = read(version === 2 ? 'memory.current' : 'memory.usage_in_bytes');
        if (!/^(max|\d+)$/.test(limit) || !/^\d+$/.test(used)) continue;
        result.cgroup = { status: 'observed', version, limitBytes: limit === 'max' ? 'max' : Number(limit), usedBytes: Number(used) };
        break;
      } catch { /* A namespace may expose its own group directly at the mount root. */ }
    }
  } catch { /* Missing capability is evidence, not a reason to change the workload. */ }
  return result;
}
