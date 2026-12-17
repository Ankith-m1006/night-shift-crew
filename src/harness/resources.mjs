import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { databaseSizeBytes } from './db.mjs';

const run = promisify(execFile);
const options = { timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { LC_ALL: 'C' } };

async function treeUsage(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  // A single snapshot, no command lines or environments. RSS sums may include
  // shared pages more than once; ps CPU percentages are not interval deltas.
  const { stdout } = await run('/bin/ps', ['-A', '-o', 'pid=,ppid=,rss=,pcpu='], options);
  const children = new Map(), usage = new Map();
  for (const line of stdout.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (!match) return null; // Do not report an incomplete tree as measured.
    const [, id, parent, rssKiB, cpu] = match.map(Number);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
    usage.set(id, { rssKiB, cpu });
  }
  if (!usage.has(pid)) return null;
  const pending = [pid], seen = new Set();
  let rssBytes = 0, cpuPercent = 0;
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const { rssKiB, cpu } = usage.get(id);
    rssBytes += rssKiB * 1024;
    cpuPercent += cpu;
    for (const child of children.get(id) ?? []) pending.push(child);
  }
  return { rssBytes, cpuPercent: Math.round(cpuPercent * 10) / 10 };
}

async function allocatedBytes(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  // du defaults to not following symlinks (notably shared workspace deps).
  const { stdout } = await run('/usr/bin/du', ['-sk', resolve(dir)], options);
  const size = /^(\d+)\s/.exec(stdout);
  const bytes = size ? Number(size[1]) * 1024 : NaN;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

// Roots supplied by the harness are disjoint. Each unavailable measurement
// stays null rather than becoming zero or suppressing the other measurements.
export async function sampleResources(pid, root, archiveDir, db) {
  const [tree, workspaceBytes, archiveBytes, databaseBytes] = await Promise.all([
    treeUsage(pid).catch(() => null), allocatedBytes(root).catch(() => null),
    allocatedBytes(archiveDir).catch(() => null), db ? databaseSizeBytes(db).catch(() => null) : null,
  ]);
  const diskBytes = [workspaceBytes, archiveBytes, databaseBytes].every(Number.isSafeInteger)
    ? workspaceBytes + archiveBytes + databaseBytes : null;
  return { rssBytes: tree?.rssBytes ?? null, cpuPercent: tree?.cpuPercent ?? null,
    workspaceBytes, archiveBytes, databaseBytes, diskBytes };
}
