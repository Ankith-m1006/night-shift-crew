import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupStaleServers, trackServer } from '../src/harness/server-pid.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'private-cleanup-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const run = join(root, 'run'), dir = join(run, 'private');
  await mkdir(dir, { recursive: true });
  return { root, run, dir };
}

test('startup logs only removed current-run archives, preserving live owners even without a server', async t => {
  const { root, run, dir } = await setup(t);
  const sibling = join(root, 'sibling/private/pronto-other');
  await mkdir(sibling, { recursive: true });
  for (const name of ['pronto-legacy', 'pronto-200-old', 'pronto-300-active', 'keep']) await mkdir(join(dir, name));
  await writeFile(join(dir, 'pronto-legacy/baseline.dump'), 'fixture');
  await symlink(sibling, join(dir, 'pronto-link'));
  await writeFile(join(dir, 'pronto-file'), 'fixture');
  const removed = [];
  const options = { alive: pid => pid === 300, onRemoved: name => removed.push(name) };
  await cleanupStaleServers(run, options);
  await cleanupStaleServers(run, options);
  assert.deepEqual(removed.sort(), ['pronto-200-old', 'pronto-legacy']);
  assert.deepEqual((await readdir(dir)).sort(), ['keep', 'pronto-300-active', 'pronto-file', 'pronto-link']);
  await access(sibling);
});

test('live server PID without a live group retains its record and prevents archive removal', async t => {
  const { run, dir } = await setup(t);
  const pid = process.pid + 100;
  trackServer(run, pid, 'a'.repeat(32));
  await mkdir(join(dir, 'pronto-legacy'));
  await assert.rejects(cleanupStaleServers(run, { alive: n => n === pid }), /PID is still live/);
  assert.deepEqual((await readdir(dir)).sort(), ['pronto-legacy', 'server.pid']);
});
