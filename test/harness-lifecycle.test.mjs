import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seed, prepareCaseFixture } from '../targets/pronto/adapter.mjs';
import { cleanupStaleServers, trackServer } from '../src/harness/server-pid.mjs';
import { dumpDatabase, readTables } from '../src/harness/db.mjs';
import { startServer } from '../src/harness/server.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'night-harness-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test('baseline is neutral; each case gets a stable appointment relative to its own start', async () => {
  const puts = [], deletes = [];
  const db = { auth: { admin: { getUserById: () => ({ data: { user: { email: 'fixture-owner@night-shift.test' } } }) } },
    from(table) { return { upsert: row => { puts.push([table, row]); return { status: 201 }; },
      delete() { deletes.push(table); return this; }, eq() { return this; }, in() { return this; } }; } };
  await seed({ env: {} }, db);
  assert.ok(puts.find(([table]) => table === 'appointments')[1].every(row => row.status === 'pending'));
  assert.deepEqual(deletes, []);
  const first = Date.parse('2026-01-02T00:00:00Z');
  for (const caseStartedAt of [first, first, first + 12 * 3_600_000]) {
    await prepareCaseFixture({ caseStartedAt }, db);
    const [table, row] = puts.at(-1);
    assert.equal(table, 'appointments'); assert.equal(row.status, 'confirmed');
    assert.equal(Date.parse(row.starts_at) - caseStartedAt, 86_400_000);
    assert.equal(Date.parse(row.ends_at) - Date.parse(row.starts_at), 1_800_000);
    assert.equal(deletes.at(-1), 'notification_log');
  }
});

test('stale cleanup scans sibling runs, refuses active/recycled groups and escalates only a marked orphan', async t => {
  const dir = await temp(t), old = join(dir, 'old'), next = join(dir, 'next');
  await mkdir(next);
  const pid = 54321, marker = 'a'.repeat(32);
  trackServer(old, pid, marker);
  const file = join(old, 'private/server.pid'), calls = [];
  let active = true, running = true, marked = false;
  const options = { alive: n => n === -pid ? running : active, matches: record => record.marker === marker && marked,
    kill(n, sig) { calls.push([n, sig]); if (sig === 'SIGKILL') running = false; }, wait: async () => {} };
  await assert.rejects(cleanupStaleServers(next, options), /live runner/);
  active = false;
  await assert.rejects(cleanupStaleServers(next, options), /verify/);
  assert.deepEqual(calls, []); await access(file);
  marked = true;
  await cleanupStaleServers(next, options);
  assert.deepEqual(calls, [[-pid, 'SIGTERM'], [-pid, 'SIGKILL']]);
  await assert.rejects(access(file), { code: 'ENOENT' });
});

test('an already cancelled server cannot probe a port or launch a child', async () => {
  await assert.rejects(startServer({ signal: AbortSignal.abort(Error('interrupted')) }), /interrupted/);
});

test('dump refuses non-private directories before invoking Docker', async t => {
  const dir = await temp(t);
  await assert.rejects(dumpDatabase({ dumpPath: join(dir, 'bad.dump') }), /private run directory/);
});

test('a hung Docker CLI is killed by the DB deadline', { timeout: 5000 }, async t => {
  const dir = await temp(t), dockerPath = join(dir, 'fake-docker');
  await writeFile(dockerPath, '#!/bin/sh\nexec /bin/sleep 10\n', { mode: 0o700 });
  await assert.rejects(readTables({ dockerPath, container: 'fixture', timeoutMs: 100 }), /psql failed \(SIGKILL\)/);
});
