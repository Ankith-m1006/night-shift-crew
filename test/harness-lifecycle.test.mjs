import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seed, prepareCaseFixture, fixtureRecipientProfiles } from '../targets/pronto/adapter.mjs';
import { cleanupStaleServers, trackServer } from '../src/harness/server-pid.mjs';
import { dumpDatabase, readTables } from '../src/harness/db.mjs';
import { openSalonStore } from '../src/harness/salon-store.mjs';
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

test('dueRecipients prepares distinct seeded clients and clears only their reminder state in both restores', async () => {
  const caseStartedAt = Date.parse('2026-01-02T00:00:00Z');
  const puts = [], deletes = [];
  const db = { auth: { admin: { getUserById: () => ({ data: { user: { email: 'fixture-owner@night-shift.test' } } }) } },
    from(table) { return { upsert: row => { puts.push([table, row]); return { status: 201 }; },
      delete() { assert.equal(table, 'notification_log'); deletes.push({}); return this; },
      eq(key, value) { deletes.at(-1)[key] = value; return this; }, in(key, value) { return this.eq(key, value); } }; } };
  await seed({ env: {} }, db);
  const clients = puts.find(([table]) => table === 'clients')[1];
  const profiles = fixtureRecipientProfiles('smtp.test');
  for (const count of [2, 3, 16]) {
    let healthy;
    for (let phase = 0; phase < 2; phase++) {
      puts.length = deletes.length = 0;
      await prepareCaseFixture({ caseStartedAt, fixture: { dueRecipients: count } }, db);
      const rows = puts.filter(([table]) => table === 'appointments').map(([, row]) => row);
      assert.equal(rows.length, count);
      assert.equal(new Set(rows.map(row => row.employee_id)).size, count);
      assert.deepEqual(deletes, rows.map(row => ({ business_id: row.business_id, ref_id: row.id, type: ['confirm', 'reminder_24h'], channel: 'email' })));
      const identities = rows.map(row => {
        assert.equal(row.status, 'confirmed');
        assert.equal(Date.parse(row.starts_at), caseStartedAt + 86_400_000);
        const client = clients.find(c => c.id === row.client_id);
        const id = profiles['api.telegram.org'].aliases[client.telegram_id];
        assert.ok(Number.isSafeInteger(id));
        for (const [host, alias] of [['chatapi.viber.com',client.viber_user_id], ['graph.facebook.com',client.whatsapp_number.slice(1)], ['api.resend.com',client.email], ['smtp.test',client.email]]) {
          assert.equal(profiles[host].aliases[alias], id);
        }
        return id;
      });
      assert.equal(new Set(identities).size, count);
      if (phase === 0) healthy = rows;
      else assert.deepEqual(rows, healthy);
    }
  }
  for (const dueRecipients of [0, 1.5, 17, '2']) {
    await assert.rejects(prepareCaseFixture({ caseStartedAt, fixture: { dueRecipients } }, db), /dueRecipients/);
  }
});

test('scheduled reminders enter the 25h upper bound at their own wall offsets', async () => {
  const rows = [], caseStartedAt = Date.parse('2026-03-01T02:00Z');
  const db = { from: table => ({ upsert(row) { if (table === 'appointments') rows.push(row); return {}; },
    delete() { return this; }, eq() { return this; }, in() { return this; } }) };
  const fixture = { dueRecipients: 3, dueMinutes: [0, 1 / 7, 120] };
  await prepareCaseFixture({ caseStartedAt, fixture }, db);
  assert.deepEqual(rows.map(r => Date.parse(r.starts_at) - 90_000_000 - caseStartedAt), fixture.dueMinutes.map(m => Math.round(m * 60000)));
  for (const dueMinutes of [[], [0, 1, NaN], [0, -1, 2]])
    await assert.rejects(prepareCaseFixture({ caseStartedAt, fixture: { ...fixture, dueMinutes } }, db), /dueMinutes/);
});

test('salon resumes live DB after kill and parked DB after stop, without re-seeding', async t => {
  const dir = await temp(t);
  let live = 'original', close, seeds = 0, failRestore = false;
  const options = { dir, identity: 'scenario:start', capture: path => writeFile(path, live),
    async restore(path) { if (failRestore) throw Error('interrupted restore'); live = await readFile(path, 'utf8'); },
    initialize() { seeds++; live = 'fixture'; }, registerClose(fn) { close = fn; } };
  await openSalonStore(options);
  live += ':tick started';
  await openSalonStore(options); // killed with no close: trust live transaction outcomes
  assert.equal(live, 'fixture:tick started');
  await close(); assert.equal(live, 'original');
  await openSalonStore(options); assert.equal(live, 'fixture:tick started');
  live += ':tick finished';
  failRestore = true; await assert.rejects(close(), /interrupted restore/);
  failRestore = false;
  live = 'unknown'; await openSalonStore(options); // current.dump already published
  assert.equal(live, 'fixture:tick started:tick finished');
  await close(); assert.equal(live, 'original'); assert.equal(seeds, 1);
  await assert.rejects(openSalonStore({ ...options, identity: 'different' }), /Incompatible/);
});

test('foreign harnesses cannot overwrite the live DB of an interrupted salon', async t => {
  const root = await temp(t), old = join(root, 'salon'), next = join(root, 'other');
  await mkdir(join(old, 'private/salon'), { recursive: true }); await mkdir(next);
  const marker = join(old, 'private/salon/state.json');
  for (const phase of ['initializing', 'active', 'parking']) {
    await writeFile(marker, JSON.stringify({ phase }));
    await assert.rejects(cleanupStaleServers(next), /interrupted salon/);
    await assert.rejects(cleanupStaleServers(old, { nonSalon: true }), /interrupted salon/);
    await cleanupStaleServers(old);
  }
  await writeFile(marker, JSON.stringify({ phase: 'parked' }));
  await cleanupStaleServers(next);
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
